package promptcontext

import (
	"fmt"

	git "CommitIssues/internal/git"
	semantic "CommitIssues/internal/semantic"
)

// ScopeRegion is the Kind identifier for conflict-region-scoped AI targets.
const ScopeRegion = "Region"

// ResolutionTargets converts parsed conflict regions into region-scoped
// DiffItems so that AI input span, prompt contract, and patch splice span
// match 1:1.
//
// When no conflict regions are available (for example, unit-test analyses
// seeded without on-disk conflict blocks), it falls back to astCollisions.
func ResolutionTargets(file string, regions []git.ConflictRegion, astCollisions []semantic.DiffItem) []semantic.DiffItem {
	if len(regions) == 0 {
		return astCollisions
	}
	targets := make([]semantic.DiffItem, 0, len(regions))
	for _, region := range regions {
		targets = append(targets, semantic.DiffItem{
			Type:         "COLLISION",
			Kind:         ScopeRegion,
			Name:         fmt.Sprintf("region_%d", region.Index),
			Line:         region.StartLine,
			File:         file,
			BaseContent:  region.Base,
			OurContent:   region.Ours,
			TheirContent: region.Theirs,
			Identity:     fmt.Sprintf("%s||%s|region_%d|%d-%d", file, ScopeRegion, region.Index, region.StartLine, region.EndLine),
		})
	}
	return targets
}
