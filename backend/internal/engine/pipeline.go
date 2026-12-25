package engine

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	ai "CommitIssues/internal/ai"
	"CommitIssues/internal/cache"
	promptcontext "CommitIssues/internal/context"
	"CommitIssues/internal/fileutil"
	git "CommitIssues/internal/git"
	graph "CommitIssues/internal/graph"
	parser "CommitIssues/internal/parser"
	prompt "CommitIssues/internal/prompt"
	report "CommitIssues/internal/report"
	"CommitIssues/internal/patch"
	"CommitIssues/internal/resolutions"
	"CommitIssues/internal/runstate"
	semantic "CommitIssues/internal/semantic"
	verification "CommitIssues/internal/verification"
)

// FileOutcome is the result of processing a single conflicted file. Errors are
// always structured (see *FileError) so a single bad file cannot terminate the
// whole run.
type FileOutcome struct {
	File       string
	Output     string
	ReportPath string
	Err        error
}

// RunResult summarizes one repository processing pass.
type RunResult struct {
	RunID      string
	Repository string
	Duration   time.Duration
	// Outcomes preserves deterministic file order.
	Outcomes  []FileOutcome
	Succeeded []FileOutcome
	Failed    []FileOutcome
}

// Summary renders a deterministic, human-readable run summary.
func (r *RunResult) Summary() string {
	var b strings.Builder
	fmt.Fprintf(&b, "run %s: %d file(s) processed (%d succeeded, %d failed) in %s\n",
		r.RunID, len(r.Outcomes), len(r.Succeeded), len(r.Failed), formatDuration(r.Duration))
	for _, failed := range r.Failed {
		fmt.Fprintf(&b, "  - failed: %v\n", failed.Err)
	}
	return b.String()
}

var debugLoggingEnabled bool

// EnableDebugLogging toggles verbose pipeline logging.
func EnableDebugLogging(enabled bool) {
	debugLoggingEnabled = enabled
}

func debugPrintf(format string, args ...interface{}) {
	if !debugLoggingEnabled {
		return
	}
	fmt.Printf(format, args...)
}

// ResolveScanRoot resolves a user-supplied path to a scan root directory.
func ResolveScanRoot(argPath string) string {
	if argPath != "" && argPath != "." {
		if filepath.IsAbs(argPath) {
			return argPath
		}
		cwd, err := os.Getwd()
		if err == nil {
			if _, err := os.Stat(filepath.Join(cwd, argPath)); err == nil {
				return filepath.Join(cwd, argPath)
			}
			if _, err := os.Stat(filepath.Join(cwd, "go.mod")); err == nil {
				parent := filepath.Dir(cwd)
				if _, err := os.Stat(filepath.Join(parent, argPath)); err == nil {
					return filepath.Join(parent, argPath)
				}
			}
		}
		return argPath
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "."
	}
	// Walk up to find git repository root or project root.
	curr := cwd
	for {
		if info, err := os.Stat(filepath.Join(curr, ".git")); err == nil && info.IsDir() {
			return curr
		}
		parent := filepath.Dir(curr)
		if parent == curr {
			break
		}
		curr = parent
	}
	if _, err := os.Stat(filepath.Join(cwd, "go.mod")); err == nil {
		return filepath.Dir(cwd)
	}
	return cwd
}

// FindConflicts returns a map of repoRoot -> conflicted files plus the
// deterministically sorted repository roots.
func FindConflicts(ctx context.Context, scanRoot string) (map[string][]string, []string, error) {
	repoRoots, err := git.FindGitRepositoryRoots(ctx, scanRoot)
	if err != nil {
		return nil, nil, err
	}

	absScanRoot, err := filepath.Abs(scanRoot)
	if err != nil {
		absScanRoot = scanRoot
	}

	conflictsByRepo := make(map[string][]string)
	for _, repoRoot := range repoRoots {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		conflictedFiles, err := git.GetConflictedFiles(ctx, repoRoot)
		if err != nil {
			// A discovery failure (Git error, filesystem error, cancellation) must
			// never be reported as a successful scan.
			return nil, nil, err
		}
		if len(conflictedFiles) == 0 {
			continue
		}

		absRepoRoot, absErr := filepath.Abs(repoRoot)
		if absErr != nil {
			absRepoRoot = repoRoot
		}

		// If scanRoot is a subdirectory of repoRoot, filter files.
		relScan, relErr := filepath.Rel(absRepoRoot, absScanRoot)
		if relErr == nil && relScan != "." && !strings.HasPrefix(relScan, "..") {
			var filtered []string
			relScanSlash := filepath.ToSlash(relScan)
			prefix := relScanSlash + "/"
			for _, f := range conflictedFiles {
				cleanF := filepath.ToSlash(f)
				if cleanF == relScanSlash || strings.HasPrefix(cleanF, prefix) {
					filtered = append(filtered, f)
				}
			}
			conflictedFiles = filtered
		}

		if len(conflictedFiles) > 0 {
			sort.Strings(conflictedFiles)
			conflictsByRepo[repoRoot] = conflictedFiles
		}
	}

	sort.Strings(repoRoots)
	return conflictsByRepo, repoRoots, nil
}

func formatDuration(d time.Duration) string {
	if d < time.Second {
		return fmt.Sprintf("%dms", d/time.Millisecond)
	}
	if d < time.Minute {
		return fmt.Sprintf("%ds", int(d.Seconds()))
	}
	minutes := int(d.Minutes())
	seconds := int(d.Seconds()) % 60
	return fmt.Sprintf("%dm%ds", minutes, seconds)
}

// ProcessRepository analyzes every conflicted file in a repository using a
// bounded, cancellation-aware worker pool.
//
// A single file failure is collected as a structured per-file error and never
// terminates the run. Terminal errors are returned only for invalid
// configuration, fatal initialization failure, cancellation or timeout.
func ProcessRepository(ctx context.Context, run *runstate.Run, repoRoot string, conflictedFiles []string, cfg Config, runAI bool) (*RunResult, error) {
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// One AST cache per run: incremental reuse within the run, no shared
	// state across runs. Config is passed by value, so this stays local.
	if cfg.ASTCache == nil {
		cfg.ASTCache = cache.NewDefault()
	}

	// Load the README once per repository before the worker pool so every
	// file in this repo sees the same excerpt without redundant I/O.
	// Missing README and disabled config both produce an empty string — no
	// README section is rendered and the prompt budget is unaffected.
	if run != nil && cfg.ReadmeContext {
		excerpt, _, readmeErr := promptcontext.LoadReadmeContext(repoRoot, cfg.ReadmeMaxBytes)
		if readmeErr != nil {
			debugPrintf("[analyze] repo %s: README load error (non-fatal): %v\n", repoRoot, readmeErr)
		}
		run.RegisterReadme(repoRoot, excerpt)
	} else if run != nil {
		// Feature disabled: register an empty excerpt so workers can read
		// consistently via run.Readme() without a missing-key branch.
		run.RegisterReadme(repoRoot, "")
	}

	files := append([]string(nil), conflictedFiles...)
	sort.Strings(files)

	result := &RunResult{RunID: runID(run), Repository: repoRoot}
	outcomes := make([]FileOutcome, len(files))
	for i, file := range files {
		outcomes[i] = FileOutcome{File: file}
	}

	start := time.Now()
	debugPrintf("[analyze] repo %s: starting %d file(s) in parallel (max concurrency=%d)\n", repoRoot, len(files), cfg.MaxConcurrency)

	var wg sync.WaitGroup
	sem := make(chan struct{}, cfg.MaxConcurrency)

	for i, file := range files {
		wg.Add(1)
		go func(idx int, target string) {
			defer wg.Done()

			// Acquire the semaphore, but abandon immediately on cancellation
			// so no new work is scheduled and no worker blocks forever.
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				outcomes[idx] = FileOutcome{File: target, Err: ctx.Err()}
				return
			}
			defer func() { <-sem }()

			outcomes[idx] = ProcessConflictFile(ctx, run, repoRoot, target, cfg, runAI)
		}(i, file)
	}
	wg.Wait()
	result.Duration = time.Since(start)

	result.Outcomes = outcomes
	for _, outcome := range outcomes {
		if outcome.Err != nil {
			result.Failed = append(result.Failed, outcome)
		} else {
			result.Succeeded = append(result.Succeeded, outcome)
		}
	}

	if run != nil {
		analyses := run.AnalysesFor(repoRoot)
		if len(analyses) > 0 {
			fileASTs := make(map[string]parser.ASTContext, len(analyses))
			for _, a := range analyses {
				fileASTs[a.File] = a.OurAST
			}
			table := semantic.BuildRepoSymbolTable(fileASTs)
			repoGraph := semantic.BuildRepoGraph(fileASTs)
			run.RegisterSymbolTable(repoRoot, table)
			run.RegisterRepoGraph(repoRoot, repoGraph)
		}
	}

	debugPrintf("[analyze] repo %s: finished in %s\n", repoRoot, formatDuration(result.Duration))

	if err := ctx.Err(); err != nil {
		return result, err
	}
	return result, nil
}


// ProcessConflictFile runs AST extraction, semantic diff, graphing and
// optionally AI resolution for a single conflicted file.
func ProcessConflictFile(ctx context.Context, run *runstate.Run, repoRoot, targetFile string, cfg Config, runAI bool) FileOutcome {
	start := time.Now()
	debugPrintf("[analyze] file %s: starting processing\n", targetFile)

	var buf bytes.Buffer
	fmt.Fprintf(&buf, "\n--- Conflict: %s ---\n", targetFile)

	if err := ctx.Err(); err != nil {
		return FileOutcome{File: targetFile, Output: buf.String(), Err: err}
	}

	conflictData, err := git.ExtractConflictVersions(ctx, repoRoot, targetFile)
	if err != nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return FileOutcome{File: targetFile, Output: buf.String(), Err: ctxErr}
		}
		code := CodeFileExtract
		var missingStage *git.MissingStageError
		if errors.As(err, &missingStage) {
			code = CodeGitStage
		}
		return FileOutcome{File: targetFile, Output: buf.String(), Err: &FileError{File: targetFile, ErrCode: code, Err: err}}
	}
	debugPrintf("[analyze] file %s: extracted versions in %s (source=%s, regions=%d)\n",
		targetFile, formatDuration(time.Since(start)), conflictData.Source, len(conflictData.Regions))
	fmt.Fprintln(&buf, "Successfully extracted Base, Ours, and Theirs code.")

	lang := parser.GetLanguageForFile(targetFile)
	baseASTData := parser.ASTContext{Functions: []parser.CodeElement{}, Variables: []parser.CodeElement{}}
	ourASTData := parser.ASTContext{Functions: []parser.CodeElement{}, Variables: []parser.CodeElement{}}
	theirASTData := parser.ASTContext{Functions: []parser.CodeElement{}, Variables: []parser.CodeElement{}}

	// Defensive fallback for direct callers bypassing ProcessRepository:
	// a per-call cache, never a package-global one.
	astCache := cfg.ASTCache
	if astCache == nil {
		astCache = cache.NewDefault()
	}

	if lang != nil {
		var err error
		ourASTData, _, err = astCache.GetOrParse(ctx, repoRoot, targetFile, []byte(conflictData.OurVersion))
		if err != nil {
			return FileOutcome{File: targetFile, Output: buf.String(), Err: &FileError{File: targetFile, ErrCode: CodeFileParse, Err: err}}
		}
		theirASTData, _, err = astCache.GetOrParse(ctx, repoRoot, targetFile, []byte(conflictData.TheirVersion))
		if err != nil {
			return FileOutcome{File: targetFile, Output: buf.String(), Err: &FileError{File: targetFile, ErrCode: CodeFileParse, Err: err}}
		}
		if conflictData.BaseVersion != "" {
			baseASTData, _, err = astCache.GetOrParse(ctx, repoRoot, targetFile, []byte(conflictData.BaseVersion))
			if err != nil {
				// A missing/failed base version is not fatal: base may legitimately be
				// empty for add/add style conflicts.
				debugPrintf("[analyze] file %s: base parse skipped: %v\n", targetFile, err)
			}
		}
		debugPrintf("[analyze] file %s: parsed ASTs in %s\n", targetFile, formatDuration(time.Since(start)))

		report.PrintASTContext(&buf, "OUR", ourASTData)
		report.PrintASTContext(&buf, "THEIR", theirASTData)
	} else {
		debugPrintf("[analyze] file %s: unsupported language, using text fallback\n", targetFile)
		fmt.Fprintf(&buf, "File %s has unsupported language grammar; using text fallback.\n", targetFile)
	}

	smartDiff, err := semantic.GenerateSmartDiffContext(ctx, baseASTData, ourASTData, theirASTData)
	if err != nil {
		return FileOutcome{File: targetFile, Output: buf.String(), Err: &FileError{File: targetFile, ErrCode: CodeInternal, Err: err}}
	}
	debugPrintf("[analyze] file %s: generated smart diff in %s (collisions=%d, ours=%d, theirs=%d)\n",
		targetFile, formatDuration(time.Since(start)), len(smartDiff.Collisions), len(smartDiff.OurChanges), len(smartDiff.TheirChanges))

	ourSemanticGraph := semantic.BuildSemanticGraph(ourASTData)
	theirSemanticGraph := semantic.BuildSemanticGraph(theirASTData)
	mergedSemanticGraph := semantic.MergeSemanticGraphs(ourSemanticGraph, theirSemanticGraph)
	conflictScope := semantic.ComputeConflictScope(mergedSemanticGraph, smartDiff.Collisions)

	promptCtx := promptcontext.BuildPromptContext(
		fmt.Sprintf("Repository root: %s", repoRoot),
		readmeExcerpt(run, repoRoot),
		[]string{conflictData.FileName},
		conflictScope,
		ourASTData,
		theirASTData,
	)
	// Soft prompt budget: trim auxiliary context (README → functions →
	// variables) without ever touching the collision payload.
	promptCtx = promptcontext.ApplyTargetBudget(promptCtx, cfg.AITargetPromptTokens)

	payload := prompt.AIRequestPayload{
		FileName:     conflictData.FileName,
		BaseCode:     conflictData.BaseVersion,
		OurCode:      conflictData.OurVersion,
		TheirCode:    conflictData.TheirVersion,
		OurASTData:   ourASTData,
		TheirASTData: theirASTData,
		SmartDiff:    smartDiff,
	}
	jsonBytes, err := prompt.MarshalAIRequestPayload(payload)
	if err != nil {
		fmt.Fprintf(&buf, "Failed to marshal AI request payload for %s: %v\n", payload.FileName, err)
	} else {
		report.PrintPayloadJSON(&buf, payload, jsonBytes)
	}

	// Compute working-tree conflict regions up front so both run-scoped storage
	// and ScopeRegion AI resolution use the exact same region list (even when
	// run is nil).
	absFilePath := filepath.Join(repoRoot, targetFile)
	var (
		wtRegions []git.ConflictRegion
		lineMaps  git.SideLineMaps
		hasWTMaps bool
	)
	if data, readErr := os.ReadFile(absFilePath); readErr == nil {
		rawText := string(data)
		parsedWT := git.ParseConflictRegions(rawText)
		if conflictData.Source == git.SourceInline {
			wtRegions = conflictData.Regions
		} else {
			wtRegions = parsedWT.Regions
		}
		if len(parsedWT.Regions) > 0 && (conflictData.Source == git.SourceInline || lineCount(parsedWT.OursText) == lineCount(conflictData.OurVersion)) {
			lineMaps = git.MapSideLinesToWorkingTree(rawText)
			hasWTMaps = true
		}
	} else if conflictData.Source == git.SourceInline {
		wtRegions = conflictData.Regions
	}

	// Register run-scoped state only once every deterministic input is computed.
	// All keys are repository-safe so identical relative paths in different
	// repositories never overwrite one another.
	if run != nil {
		run.RegisterPromptContext(repoRoot, conflictData.FileName, promptCtx)
		graphDiff := smartDiff
		graphScope := conflictScope
		fullGraphForUI := mergedSemanticGraph
		if sigSeeds := graph.SignatureChangedSeeds(smartDiff); len(sigSeeds) > 0 {
			combined := make([]semantic.DiffItem, 0, len(smartDiff.Collisions)+len(sigSeeds))
			combined = append(combined, smartDiff.Collisions...)
			combined = append(combined, sigSeeds...)
			graphScope = semantic.ComputeConflictScope(mergedSemanticGraph, combined)
		}
		if hasWTMaps {
			graphDiff, graphScope = remapGraphLines(graphDiff, graphScope, lineMaps)
			_, fullGraphForUI = remapGraphLines(semantic.SmartDiffResult{}, fullGraphForUI, lineMaps)
		}
		cyGraph := graph.BuildCyGraph(repoRoot, conflictData.FileName, graphDiff, graphScope)
		cyGraph = graph.IncludeClassMembers(cyGraph, repoRoot, conflictData.FileName, fullGraphForUI)
		endByID, endByDecl, maxByClass := collectRealEndLines(baseASTData, ourASTData, theirASTData, lineMaps, hasWTMaps)
		cyGraph = graph.ApplyRealEndLines(cyGraph, endByID, endByDecl, maxByClass)
		run.RegisterGraph(repoRoot, conflictData.FileName, cyGraph)

		// ── Phase 2: compute working-tree hashes and capture conflict regions ──
		var (
			contentHash         string
			regionContextHashes map[string]string
		)
		if ch, rh, hashErr := fileutil.RegionContextHashesForFile(absFilePath); hashErr == nil {
			contentHash = ch
			regionContextHashes = rh
		} else {
			debugPrintf("[analyze] file %s: Phase 2 hash skipped: %v\n", targetFile, hashErr)
		}

		run.RegisterAnalysis(repoRoot, promptcontext.FileAnalysis{
			Repository:          repoRoot,
			File:                conflictData.FileName,
			RepositorySummary:   fmt.Sprintf("Repository root: %s", repoRoot),
			PromptContext:       promptCtx,
			BaseAST:             baseASTData,
			OurAST:              ourASTData,
			TheirAST:            theirASTData,
			SmartDiff:           smartDiff,
			ContentHash:         contentHash,
			ConflictRegions:     wtRegions,
			RegionContextHashes: regionContextHashes,
			ParserVersion:       fileutil.ParserVersion,
			AnalysisTimestamp:   time.Now().UTC(),
		})
	}

	var reportPath string
	if jsonBytes != nil && run != nil {
		reportPath = run.SaveReport(repoRoot, conflictData.FileName, jsonBytes)
		if reportPath == "" {
			fmt.Fprintf(&buf, "Warning: failed to cache report for %s\n", conflictData.FileName)
		}
	}

	report.PrintDiffReport(&buf, smartDiff)

	if runAI {
		targets := promptcontext.ResolutionTargets(conflictData.FileName, wtRegions, smartDiff.Collisions)
		if err := runAIResolution(ctx, run, repoRoot, absFilePath, &buf, targetFile, targets, promptCtx, cfg); err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return FileOutcome{File: targetFile, Output: buf.String(), Err: ctxErr}
			}
			return FileOutcome{File: targetFile, Output: buf.String(), Err: &FileError{File: targetFile, ErrCode: CodeInternal, Err: err}}
		}

		// The cached report is intentionally retained after AI resolution: it
		// is part of the run's audit trail (suggestions and resolutions
		// reference the analysis snapshot). Reports are run-scoped and bounded
		// by the number of conflicted files in the run.
	}

	debugPrintf("[analyze] file %s: finished in %s\n", targetFile, formatDuration(time.Since(start)))
	return FileOutcome{File: targetFile, Output: buf.String(), ReportPath: reportPath}
}

// runAIResolution resolves each collision in order, honoring cancellation,
// applying the configured health check, per-request timeout and retry policy,
// and recording every outcome as a run-scoped suggestion.
func runAIResolution(ctx context.Context, run *runstate.Run, repoRoot, absFilePath string, buf *bytes.Buffer, targetFile string, targets []semantic.DiffItem, promptCtx promptcontext.PromptContextIR, cfg Config) error {
	debugPrintf("[analyze] file %s: starting AI resolution for %d collision(s) via %s\n", targetFile, len(targets), cfg.AI.Provider)
	fmt.Fprintf(buf, "\nInitializing AI Provider: %s (model: %s)...\n", cfg.AI.Provider, cfg.AI.Model)

	// The engine-level confidence threshold governs the pipeline; keep the
	// shared AI config in sync so suggestion statuses use one source.
	aiConfig := cfg.AI
	aiConfig.ConfidenceThreshold = cfg.ConfidenceThreshold

	resolver, err := ai.GetResolver(aiConfig)
	if err != nil {
		debugPrintf("[analyze] file %s: AI provider initialization failed: %v\n", targetFile, err)
		fmt.Fprintf(buf, "Failed to initialize AI provider: %v\n", err)
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		recordAISetupFailures(run, repoRoot, targetFile, targets, aiConfig, err)
		return nil
	}

	// Provider health check before generation: typed and actionable.
	if err := ai.CheckProvider(ctx, aiConfig, nil); err != nil {
		debugPrintf("[analyze] file %s: AI provider health check failed: %v\n", targetFile, err)
		fmt.Fprintf(buf, "AI provider unavailable: %v\n", err)
		if ctxErr := ctx.Err(); ctxErr != nil {
			return ctxErr
		}
		recordAISetupFailures(run, repoRoot, targetFile, targets, aiConfig, err)
		return nil
	}

	for i, collision := range targets {
		if err := ctx.Err(); err != nil {
			return err
		}
		collisionStart := time.Now()
		fmt.Fprintf(buf, "  -> Requesting AI resolution for [%s] %s (Line %d)...\n", collision.Kind, collision.Name, collision.Line)

		started := time.Now().UTC()
		res, aiErr := ai.ResolveCollisionWithRetry(ctx, aiConfig, resolver, collision, promptCtx)
		duration := formatDuration(time.Since(collisionStart))

		var cachedVerification *verification.Result
		if run != nil {
			analysis, _ := run.GetAnalysis(repoRoot, targetFile)
			region, hasRegion := git.MatchConflictRegion(analysis.ConflictRegions, collision.Line, collision.OurContent, collision.TheirContent, collision.BaseContent)
			var regionID string
			if hasRegion {
				regionID = fmt.Sprintf("%d", region.Index)
			}

			item := runstate.Suggestion{
				ID:           runstate.SuggestionKey(repoRoot, targetFile, semantic.DiffKey(collision)),
				File:         targetFile,
				Repository:   repoRoot,
				Collision:    collision,
				CollisionKey: semantic.DiffKey(collision),
				Revision:     1,
				RegionID:     regionID,
				Provider:     aiConfig.Provider,
				Model:        aiConfig.Model,
				StartedAt:    started,
				CompletedAt:  time.Now().UTC(),
			}
			if aiErr != nil {
				typed := ai.AsError(aiErr)
				if ctxErr := ctx.Err(); ctxErr != nil {
					typed = ai.AsError(ctxErr)
				}
				item.Status = runstate.StatusFailed
				item.ErrorCode = string(typed.Code)
				item.Retryable = typed.Retryable
				item.ErrorMessage = typed.Error()
			} else {
				item.Resolution = *res
				item.Status = runstate.StatusComplete
				// Local deterministic verification replaces the (deprecated)
				// AI self-reported confidence gating per docs/design_decisions.md.
				// Verification needs the FULL proposed file (not the bare snippet)
				// so its syntax check parses real code instead of an isolated
				// fragment; build it by splicing the replacement into the region.
				verificationRes := verification.EvaluateReplacement(targetFile, res.SuggestedCode, proposedFileFor(absFilePath, region, res.SuggestedCode), region)
				cachedVerification = &verificationRes
				item.Verification = &verificationRes
				if verificationRes.Status == verification.StatusNeedsReview {
					item.Status = runstate.StatusManualReview
				}
				contextHash := ""
				if analysis.RegionContextHashes != nil {
					contextHash = analysis.RegionContextHashes[regionID]
				}
				resolutionRecord := resolutions.Resolution{
					ID:               resolutions.NewID(),
					SuggestionID:     item.ID,
					RunID:            run.ID,
					Repository:       repoRoot,
					File:             targetFile,
					CollisionKey:     semantic.DiffKey(collision),
					Revision:         1,
					RegionID:         regionID,
					StartLine:        region.StartLine,
					EndLine:          region.EndLine,
					ContentHash:      analysis.ContentHash,
					ContextHash:      contextHash,
					Base:             region.Base,
					Ours:             region.Ours,
					Theirs:           region.Theirs,
					Replacement:      res.SuggestedCode,
					Status:           resolutions.StatusProposed,
					ApprovalStatus:   resolutions.ApprovalNone,
					ValidationStatus: resolutions.ValidationNotRun,
					CreatedAt:        time.Now().UTC(),
				}
				if item.Status == runstate.StatusManualReview {
					resolutionRecord.Status = resolutions.StatusManualReview
				}
				savedRes := run.SaveResolution(resolutionRecord)
				item.ResolutionID = savedRes.ID
			}
			run.SaveSuggestion(repoRoot, item)
		}

		if aiErr != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			debugPrintf("[analyze] file %s: collision %d/%d failed after %s: %v\n", targetFile, i+1, len(targets), duration, aiErr)
			fmt.Fprintf(buf, "     ⚠ AI Error: %v\n", aiErr)
			continue
		}

		// Local deterministic verification replaces the (deprecated) AI
		// self-reported confidence per docs/design_decisions.md. The conflict
		// region is matched from the stored analysis when one exists; an empty
		// region short-circuits the content-size sanity checks. The full proposed
		// file is built so the syntax check is meaningful.
		var verificationRes verification.Result
		if cachedVerification != nil {
			verificationRes = *cachedVerification
		} else {
			verificationRegion := git.ConflictRegion{}
			if run != nil {
				if analysis, ok := run.GetAnalysis(repoRoot, targetFile); ok {
					verificationRegion, _ = git.MatchConflictRegion(analysis.ConflictRegions, collision.Line, collision.OurContent, collision.TheirContent, collision.BaseContent)
				}
			}
			verificationRes = verification.EvaluateReplacement(targetFile, res.SuggestedCode, proposedFileFor(absFilePath, verificationRegion, res.SuggestedCode), verificationRegion)
		}
		debugPrintf("[analyze] file %s: collision %d/%d resolved in %s (local verification score=%d%%)\n", targetFile, i+1, len(targets), duration, verificationRes.Score)
		fmt.Fprintf(buf, "     ✓ Resolved (Local Verification Score: %d%%)\n", verificationRes.Score)
		fmt.Fprintf(buf, "       Explanation: %s\n", res.Explanation)
		fmt.Fprintf(buf, "       Suggested Code:\n")
		for _, line := range strings.Split(res.SuggestedCode, "\n") {
			fmt.Fprintf(buf, "         %s\n", line)
		}
	}
	return nil
}

func recordAISetupFailures(run *runstate.Run, repoRoot, targetFile string, targets []semantic.DiffItem, cfg ai.Config, err error) {
	if run == nil {
		return
	}
	typed := ai.AsError(err)
	now := time.Now().UTC()
	for _, collision := range targets {
		key := semantic.DiffKey(collision)
		run.SaveSuggestion(repoRoot, runstate.Suggestion{
			ID:           runstate.SuggestionKey(repoRoot, targetFile, key),
			File:         targetFile,
			Repository:   repoRoot,
			Collision:    collision,
			CollisionKey: key,
			Provider:     cfg.Provider,
			Model:        cfg.Model,
			Status:       runstate.StatusFailed,
			ErrorCode:    string(typed.Code),
			Retryable:    typed.Retryable,
			ErrorMessage: typed.Error(),
			StartedAt:    now,
			CompletedAt:  now,
		})
	}
}

func runID(run *runstate.Run) string {
	if run == nil {
		return ""
	}
	return run.ID
}

// proposedFileFor reads the working-tree file at absFilePath, splices the
// replacement into the given conflict region, and returns the full resulting
// file content. It is used by deterministic verification so its syntax check
// runs against a complete file rather than an isolated code fragment.
//
// When the file cannot be read, the region is empty, or the splice fails, it
// falls back to the replacement snippet so verification still produces a
// verdict (the caller's region-level checks remain valid either way).
func proposedFileFor(absFilePath string, region git.ConflictRegion, replacement string) string {
	if absFilePath == "" || region.EndLine < region.StartLine {
		return replacement
	}
	original, err := os.ReadFile(absFilePath)
	if err != nil {
		return replacement
	}
	proposed, err := patch.BuildProposedContent(string(original), region, replacement)
	if err != nil {
		return replacement
	}
	return proposed
}

// readmeExcerpt retrieves the README excerpt registered for a repository by
// ProcessRepository. Returns an empty string when run is nil (direct test
// callers that bypass ProcessRepository) or when no excerpt was stored.
func readmeExcerpt(run *runstate.Run, repoRoot string) string {
	if run == nil {
		return ""
	}
	excerpt, _ := run.Readme(repoRoot)
	return excerpt
}

func lineCount(s string) int {
	if s == "" {
		return 0
	}
	return strings.Count(strings.TrimSuffix(s, "\n"), "\n") + 1
}

// remapGraphLines returns copies of smartDiff and conflictScope whose Line
// numbers reflect the real working-tree file on disk instead of the
// marker-stripped ours/theirs/base views.
func remapGraphLines(diff semantic.SmartDiffResult, scope semantic.SemanticGraph, maps git.SideLineMaps) (semantic.SmartDiffResult, semantic.SemanticGraph) {
	remapSlice := func(items []semantic.DiffItem, isOurs bool, isCollision bool) []semantic.DiffItem {
		if len(items) == 0 {
			return items
		}
		out := make([]semantic.DiffItem, len(items))
		for i, it := range items {
			switch {
			case isCollision:
				it.Line = git.MapLine(maps.Ours, it.Line)
			case it.Type == "DELETED":
				it.Line = git.MapLine(maps.Base, it.Line)
			case isOurs:
				it.Line = git.MapLine(maps.Ours, it.Line)
			default:
				it.Line = git.MapLine(maps.Theirs, it.Line)
			}
			out[i] = it
		}
		return out
	}

	mappedDiff := semantic.SmartDiffResult{
		Collisions:   remapSlice(diff.Collisions, true, true),
		OurChanges:   remapSlice(diff.OurChanges, true, false),
		TheirChanges: remapSlice(diff.TheirChanges, false, false),
	}

	mappedScope := semantic.SemanticGraph{
		Nodes: make([]semantic.SemanticNode, len(scope.Nodes)),
		Edges: append([]semantic.SemanticEdge(nil), scope.Edges...),
	}
	for i, n := range scope.Nodes {
		n.Line = git.MapLine(maps.Ours, n.Line)
		mappedScope.Nodes[i] = n
	}

	return mappedDiff, mappedScope
}

// collectRealEndLines records real working-tree EndLine values across base,
// ours, and theirs ASTs so /api/graph nodes (especially classes whose methods
// span conflict regions) carry accurate on-disk line ranges.
func collectRealEndLines(
	baseAST, ourAST, theirAST parser.ASTContext,
	maps git.SideLineMaps,
	hasWTMaps bool,
) (endByID map[string]int, endByDecl map[string]int, maxByClass map[string]int) {
	endByID = make(map[string]int)
	endByDecl = make(map[string]int)
	maxByClass = make(map[string]int)

	record := func(ast parser.ASTContext, sideMap []int) {
		process := func(el parser.CodeElement, isCallableOrDecl bool) {
			if el.EndLine <= 0 {
				return
			}
			end := el.EndLine
			if hasWTMaps {
				end = git.MapLine(sideMap, end)
			}
			id := semantic.SymbolIdentity(el)
			if end > endByID[id] {
				endByID[id] = end
			}
			declKey := "decl|" + semantic.DeclarationKey(el)
			if end > endByDecl[declKey] {
				endByDecl[declKey] = end
			}
			if isCallableOrDecl && el.Scope != "" {
				switch strings.ToLower(el.Kind) {
				case "function", "method", "constructor":
					if end > maxByClass[el.Scope] {
						maxByClass[el.Scope] = end
					}
				}
			}
		}
		for _, fn := range ast.Functions {
			process(fn, true)
		}
		for _, v := range ast.Variables {
			process(v, false)
		}
	}

	record(baseAST, maps.Base)
	record(ourAST, maps.Ours)
	record(theirAST, maps.Theirs)
	return endByID, endByDecl, maxByClass
}

