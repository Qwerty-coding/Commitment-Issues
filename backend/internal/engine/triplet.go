package engine

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	ai "CommitIssues/internal/ai"
	promptcontext "CommitIssues/internal/context"
	git "CommitIssues/internal/git"
	parser "CommitIssues/internal/parser"
	"CommitIssues/internal/patch"
	semantic "CommitIssues/internal/semantic"
	verification "CommitIssues/internal/verification"
)

// resolveTripletCollision and checkTripletProvider are package-level seams so
// tests can exercise multi-collision assembly without contacting a provider.
var (
	resolveTripletCollision = ai.ResolveCollisionWithRetry
	checkTripletProvider    = ai.CheckProvider
)

// TripletResult is the outcome of resolving a conflict from three-way file content.
type TripletResult struct {
	// Resolution is the complete merged file content, built by splicing each
	// region's replacement into the 3-way merged file.
	Resolution string
	// VerificationScore is the deterministic score of Resolution.
	VerificationScore int
	// UnifiedDiff is the informational diff between ours and Resolution.
	UnifiedDiff string
	// Collisions and Resolved report how many conflict regions were found and
	// how many replacements were assembled.
	Collisions int
	Resolved   int
}

// ResolveFileTriplet resolves a conflict from three raw file contents
// (base, ours, theirs) without requiring an existing git repository or working tree.
// This is the direct entry point for git mergetool drivers.
//
// It generates a diff3 3-way merge using `git merge-file -p --diff3`, resolves
// every conflict region using ScopeRegion targets (keeping full AST context in
// PromptContext), and splices each region replacement back into its exact
// conflict block without overwriting enclosing code.
func ResolveFileTriplet(ctx context.Context, filename, base, ours, theirs string, cfg Config) (*TripletResult, error) {
	if err := cfg.Validate(); err != nil {
		return nil, fmt.Errorf("config invalid: %w", err)
	}
	if err := cfg.AI.Validate(); err != nil {
		return nil, fmt.Errorf("AI config invalid: %w", err)
	}

	// Parse versions into ASTContext (still validates language support and
	// enriches AI prompt context with enclosing signatures and call graphs).
	baseASTData, baseErr := parser.ParseAndExtract(filename, []byte(base))
	if base != "" && baseErr != nil {
		return nil, fmt.Errorf("parse base %s: %w", filename, baseErr)
	}
	ourASTData, ourErr := parser.ParseAndExtract(filename, []byte(ours))
	if ourErr != nil {
		return nil, fmt.Errorf("parse ours %s: %w", filename, ourErr)
	}
	theirASTData, theirErr := parser.ParseAndExtract(filename, []byte(theirs))
	if theirErr != nil {
		return nil, fmt.Errorf("parse theirs %s: %w", filename, theirErr)
	}

	wholeRegion := git.ConflictRegion{
		Index:     0,
		StartLine: 1,
		EndLine:   countLines(ours),
		Base:      base,
		Ours:      ours,
		Theirs:    theirs,
		HasBase:   base != "",
	}

	if ours == theirs {
		resScore := verification.Evaluate(filename, ours, wholeRegion)
		return &TripletResult{
			Resolution:        ours,
			VerificationScore: resScore.Score,
		}, nil
	}

	mergedWithMarkers, hasConflicts, mergeErr := mergeFileDiff3(ctx, base, ours, theirs)
	if mergeErr != nil {
		return nil, fmt.Errorf("3-way merge %s: %w", filename, mergeErr)
	}
	if !hasConflicts {
		vResult := verification.Evaluate(filename, mergedWithMarkers, wholeRegion)
		return &TripletResult{
			Resolution:        mergedWithMarkers,
			VerificationScore: vResult.Score,
			UnifiedDiff:       buildTripletDiff(filename, ours, mergedWithMarkers),
		}, nil
	}

	parsed := git.ParseConflictRegions(mergedWithMarkers)
	if len(parsed.Regions) == 0 {
		return nil, fmt.Errorf("3-way merge %s reported conflicts but no conflict markers were parsed", filename)
	}

	if err := checkTripletProvider(ctx, cfg.AI, nil); err != nil {
		return nil, err
	}

	// Build semantic diff & graph for rich <context>, while targeting ScopeRegion.
	smartDiff := semantic.GenerateSmartDiff(ctx, baseASTData, ourASTData, theirASTData)
	ourSemanticGraph := semantic.BuildSemanticGraph(ourASTData)
	theirSemanticGraph := semantic.BuildSemanticGraph(theirASTData)
	mergedSemanticGraph := semantic.MergeSemanticGraphs(ourSemanticGraph, theirSemanticGraph)
	conflictScope := semantic.ComputeConflictScope(mergedSemanticGraph, smartDiff.Collisions)

	promptCtx := promptcontext.BuildPromptContext(
		"triplet-resolution",
		"",
		[]string{filename},
		conflictScope,
		ourASTData,
		theirASTData,
	)
	promptCtx = promptcontext.ApplyTargetBudget(promptCtx, cfg.AITargetPromptTokens)

	resolver, err := ai.GetResolver(cfg.AI)
	if err != nil {
		return nil, fmt.Errorf("get AI resolver: %w", err)
	}

	targets := promptcontext.ResolutionTargets(filename, parsed.Regions, nil)
	replacements := make([]string, len(targets))
	for i, target := range targets {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		res, aiErr := resolveTripletCollision(ctx, cfg.AI, resolver, target, promptCtx)
		if aiErr != nil {
			return nil, fmt.Errorf("AI resolution for %s %q: %w", target.Kind, target.Name, aiErr)
		}
		replacements[i] = res.SuggestedCode
	}

	// Splice in reverse region order so earlier [StartLine..EndLine] indices
	// remain valid after later regions are replaced.
	merged := mergedWithMarkers
	for i := len(parsed.Regions) - 1; i >= 0; i-- {
		var spliceErr error
		merged, spliceErr = patch.BuildProposedContent(merged, parsed.Regions[i], replacements[i])
		if spliceErr != nil {
			return nil, fmt.Errorf("assemble resolved file (region %d): %w", parsed.Regions[i].Index, spliceErr)
		}
	}

	vResult := verification.Evaluate(filename, merged, wholeRegion)

	return &TripletResult{
		Resolution:        merged,
		VerificationScore: vResult.Score,
		UnifiedDiff:       buildTripletDiff(filename, ours, merged),
		Collisions:        len(targets),
		Resolved:          len(targets),
	}, nil
}

// mergeFileDiff3 invokes `git merge-file -p --diff3` directly (no shell) on
// temporary files holding base, ours, and theirs. Exit code 0 means a clean
// merge with no conflicts; exit codes 1..127 indicate conflicts in stdout.
func mergeFileDiff3(ctx context.Context, base, ours, theirs string) (string, bool, error) {
	tmpDir, err := os.MkdirTemp("", "ci-triplet-*")
	if err != nil {
		return "", false, err
	}
	defer os.RemoveAll(tmpDir)

	oursPath := filepath.Join(tmpDir, "ours")
	basePath := filepath.Join(tmpDir, "base")
	theirsPath := filepath.Join(tmpDir, "theirs")

	if err := os.WriteFile(oursPath, []byte(ours), 0o600); err != nil {
		return "", false, err
	}
	if err := os.WriteFile(basePath, []byte(base), 0o600); err != nil {
		return "", false, err
	}
	if err := os.WriteFile(theirsPath, []byte(theirs), 0o600); err != nil {
		return "", false, err
	}

	cmd := exec.CommandContext(ctx,
		"git", "merge-file", "-p", "--diff3",
		"-L", "ours", "-L", "base", "-L", "theirs",
		oursPath, basePath, theirsPath,
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	runErr := cmd.Run()
	if runErr == nil {
		return stdout.String(), false, nil
	}
	if ctxErr := ctx.Err(); ctxErr != nil {
		return "", false, ctxErr
	}
	var exitErr *exec.ExitError
	if errors.As(runErr, &exitErr) && exitErr.ExitCode() >= 1 && exitErr.ExitCode() <= 127 && stdout.Len() > 0 {
		return stdout.String(), true, nil
	}
	return "", false, fmt.Errorf("git merge-file failed: %w (%s)", runErr, strings.TrimSpace(stderr.String()))
}

func countLines(content string) int {
	if content == "" {
		return 1
	}
	trimmed := strings.TrimSuffix(content, "\n")
	if trimmed == "" {
		return 1
	}
	return strings.Count(trimmed, "\n") + 1
}

// buildTripletDiff renders a small informational diff without importing the
// patch package's private diff helper.
func buildTripletDiff(filename, before, after string) string {
	if before == after {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "--- a/%s\n+++ b/%s\n", filename, filename)
	for _, line := range strings.Split(before, "\n") {
		b.WriteString("-")
		b.WriteString(line)
		b.WriteString("\n")
	}
	for _, line := range strings.Split(after, "\n") {
		b.WriteString("+")
		b.WriteString(line)
		b.WriteString("\n")
	}
	return b.String()
}
