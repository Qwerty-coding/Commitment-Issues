import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { MemoryRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom'
import Suggestions from './suggestions'
import Resolve from './resolve'
import {
  computeChangedLines,
  formatDuration,
  formatErrorDetail,
  getConflictDisplayName,
  getSuggestionErrorMessage,
  mergeConflictsWithSuggestions,
} from './resolveHelpers'

const mockSuggestions = [
  {
    id: 'sug-1',
    file: 'src/calc.js',
    provider: 'ollama',
    model: 'codellama',
    repository: 'my-repo',
    collisionKey: 'calculate-Function',
    collision: {
      name: 'calculate',
      kind: 'Function',
      line: 42,
    },
    resolutionId: 'res-1',
    status: 'proposed',
    resolution: {
      confidence_score: 88,
      explanation: 'Unified both addition and multiplication logic',
      resolved_code: 'function calculate(x) { return x * 2 + 1; }',
      conflict_type: 'Function',
    },
  },
]

const mockResolution = {
  id: 'res-1',
  resolutionId: 'res-1',
  status: 'proposed',
  approvalStatus: 'none',
  validationStatus: 'passed',
}

beforeEach(() => {
  globalThis.fetch = vi.fn((url) => {
    const urlStr = String(url)
    if (urlStr.includes('/api/suggestions')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: mockSuggestions, meta: { total: 1, failed: 0 } }),
      })
    }
    if (urlStr.includes('/api/resolutions/res-1/preview')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            ...mockResolution,
            status: 'previewed',
            previewDiff: '@@ -1 +1 @@\n-old\n+new',
          },
          proposedContent: 'new',
        }),
      })
    }
    if (urlStr.includes('/api/resolutions/res-1/approve')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({
          success: true,
          data: { ...mockResolution, status: 'approved', approvalStatus: 'approved' },
        }),
      })
    }
    if (urlStr.includes('/api/resolutions/res-1')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: mockResolution }),
      })
    }
    if (urlStr.includes('/api/analysis')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: [] }),
      })
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Suggestions / Resolve Workspace', () => {
  it('renders suggestion details and Not verified when verification data is absent', async () => {
    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    await waitFor(() => expect(screen.getAllByText('src/calc.js').length).toBeGreaterThan(0))
    expect(screen.getAllByText('calculate').length).toBeGreaterThan(0)
    expect(screen.getByText(/· Line 42/i)).toBeInTheDocument()
    expect(screen.getByText('Not verified')).toBeInTheDocument()
    expect(screen.getByText(/Unified both addition and multiplication/i)).toBeInTheDocument()
  })

  it('requires Preview Diff before enabling Explicitly Approve', async () => {
    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    const approveBtn = await screen.findByRole('button', { name: /Explicitly Approve/i })
    expect(approveBtn).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: /Preview Diff/i }))
    await waitFor(() => expect(approveBtn).toBeEnabled())

    fireEvent.click(approveBtn)

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/resolutions/res-1/approve'),
        expect.objectContaining({ method: 'POST' })
      )
    })
  })

  it('displays provider unavailable error when code is PROVIDER_UNAVAILABLE', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({
        success: false,
        error: {
          code: 'PROVIDER_UNAVAILABLE',
          message: 'PROVIDER_UNAVAILABLE: Ollama is unreachable at localhost:11434',
        },
      }),
    })

    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText('AI is offline. Start Ollama, then Retry.')).toBeInTheDocument()
    })
    const details = screen.getByText('Technical details').closest('details')
    expect(details).not.toHaveAttribute('open')
    expect(details.textContent).toContain('PROVIDER_UNAVAILABLE: Ollama is unreachable at localhost:11434')
    expect(details.textContent).not.toContain('PROVIDER_UNAVAILABLE: PROVIDER_UNAVAILABLE:')
  })

  it('shows single short offline banner without No suggestion box or deduplication copy', async () => {
    const analysisOne = [
      {
        file: 'conflicts/sample2.py',
        repository: 'my-repo',
        conflictRegions: [
          {
            index: 0,
            startLine: 61,
            endLine: 80,
            base: '',
            ours: 'def apply_discounts():\n    return 1',
            theirs: 'def apply_discounts():\n    return 2',
          },
        ],
        smartDiff: { collisions: [] },
      },
    ]

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: analysisOne }) })
      }
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: false,
          status: 503,
          json: async () => ({
            success: false,
            error: {
              code: 'PROVIDER_UNAVAILABLE',
              message: 'PROVIDER_UNAVAILABLE: connection refused',
            },
          }),
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter>
        <Resolve />
      </MemoryRouter>
    )

    expect(await screen.findByText('AI provider is unreachable. Check the connection, then Retry.')).toBeInTheDocument()
    expect(screen.queryByText(/No suggestion available/i)).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/dedup/i)
    const details = screen.getByText('Technical details').closest('details')
    expect(details.textContent).toContain('PROVIDER_UNAVAILABLE: connection refused')
    expect(details.textContent).not.toContain('PROVIDER_UNAVAILABLE: PROVIDER_UNAVAILABLE:')
  })

  it('shows provider-aware messages, specific config hints, full-page timeout toggle, and redacts API keys', async () => {
    expect(getSuggestionErrorMessage('PROVIDER_UNAVAILABLE', 'Post http://127.0.0.1:11434/v1: refused', '')).toBe(
      'AI is offline. Start Ollama, then Retry.'
    )
    expect(getSuggestionErrorMessage('PROVIDER_UNAVAILABLE', 'connection reset', 'ollama')).toBe(
      'AI is offline. Start Ollama, then Retry.'
    )
    expect(getSuggestionErrorMessage('PROVIDER_UNAVAILABLE', 'dial tcp api.groq.com:443: refused', 'groq')).toBe(
      'AI provider is unreachable. Check the connection, then Retry.'
    )
    expect(getSuggestionErrorMessage('PROVIDER_UNAVAILABLE', 'Post https://generativelanguage.googleapis.com: refused', '')).toBe(
      'AI provider is unreachable. Check the connection, then Retry.'
    )
    expect(getSuggestionErrorMessage('PROVIDER_UNAVAILABLE', 'connection refused', '')).toBe(
      'AI provider is unreachable. Check the connection, then Retry.'
    )
    expect(getSuggestionErrorMessage('API_KEY_MISSING')).toBe(
      'AI API key is missing. Set the key, then Retry.'
    )
    expect(getSuggestionErrorMessage('MODEL_MISSING')).toBe(
      'Configured AI model was not found. Check the model name, then Retry.'
    )
    expect(getSuggestionErrorMessage('BASE_URL_INVALID')).toBe(
      'AI base URL is invalid. Check the URL, then Retry.'
    )
    expect(getSuggestionErrorMessage('AI_CONFIG_INVALID')).toBe(
      'AI provider configuration is invalid. Check configuration, then Retry.'
    )

    const redacted = formatErrorDetail(
      'API_KEY_MISSING',
      'API_KEY_MISSING: bad key AIzaSySecretKey1234567890 sk-abc123456789 gsk_xyz987654321 Bearer tok_secret ?key=querysecret',
    )
    expect(redacted).not.toContain('AIzaSySecretKey1234567890')
    expect(redacted).not.toContain('sk-abc123456789')
    expect(redacted).not.toContain('gsk_xyz987654321')
    expect(redacted).not.toContain('tok_secret')
    expect(redacted).not.toContain('querysecret')
    expect(redacted).not.toContain('API_KEY_MISSING: API_KEY_MISSING:')

    // Full-page TIMEOUT screen uses the same message helper and Technical details toggle.
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 504,
      json: async () => ({
        success: false,
        error: {
          code: 'TIMEOUT',
          message: 'TIMEOUT: context deadline exceeded api_key=supersecret123',
        },
      }),
    })

    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    expect(await screen.findByText('AI request timed out. Try again or check the provider.')).toBeInTheDocument()
    const details = screen.getByText('Technical details').closest('details')
    expect(details).not.toHaveAttribute('open')
    expect(details.textContent).not.toContain('supersecret123')
    expect(details.textContent).not.toContain('TIMEOUT: TIMEOUT:')
  })

  it('renders Check score and findings checklist when provided', async () => {
    const verifiedSuggestion = [
      {
        ...mockSuggestions[0],
        id: 'sug-2',
        verification: {
          score: 65,
          status: 'needs_review',
          findings: [
            { check: 'markers', weight: 15, details: 'proposed content still contains conflict markers' },
            { check: 'preservation', weight: 20, details: 'lost essential imports' },
          ],
        },
      },
    ]

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: verifiedSuggestion, meta: { total: 1, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    await waitFor(() => expect(screen.getByText(/Check score: 65\/100/i)).toBeInTheDocument())
    expect(screen.getByText(/Deterministic Verification Findings/i)).toBeInTheDocument()
    expect(screen.getByText(/proposed content still contains conflict markers/i)).toBeInTheDocument()
    expect(screen.getByText(/lost essential imports/i)).toBeInTheDocument()
  })

  it('keeps Not verified for edited code even after reload', async () => {
    const editedSuggestion = [
      {
        ...mockSuggestions[0],
        resolution: {
          ...mockSuggestions[0].resolution,
          suggested_code: 'function calculate(x) { return x; }',
        },
        verification: {
          score: 92,
          status: 'verified',
          findings: [],
        },
      },
    ]
    const persistedEditedRes = {
      id: 'res-1',
      status: 'previewed',
      approvalStatus: 'none',
      replacement: 'function calculate(x) { return x + 10; }',
    }

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: editedSuggestion, meta: { total: 1, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/resolutions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [persistedEditedRes] }),
        })
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    await waitFor(() => expect(screen.getByText('Not verified')).toBeInTheDocument())
    expect(screen.queryByText(/Check score/i)).not.toBeInTheDocument()
  })

  it('resets to Preview and clears Check score when editing after approval', async () => {
    const sugWithCode = [
      {
        ...mockSuggestions[0],
        resolution: {
          ...mockSuggestions[0].resolution,
          suggested_code: 'function calculate(x) { return x; }',
        },
        verification: { score: 95, status: 'verified', findings: [] },
      },
    ]
    const approvedRes = {
      id: 'res-1',
      status: 'approved',
      approvalStatus: 'approved',
      replacement: 'function calculate(x) { return x; }',
    }

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: sugWithCode, meta: { total: 1, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/resolutions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [approvedRes] }),
        })
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    const { container } = render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    await waitFor(() => expect(screen.getByText(/Check score: 95\/100/i)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /Apply Patch/i })).toBeEnabled()

    fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }))
    const textarea = container.querySelector('textarea.resolution-edit-area')
    fireEvent.change(textarea, { target: { value: 'function calculate(x) { return x * 3; }' } })

    expect(screen.getByText('Not verified')).toBeInTheDocument()
    expect(screen.getByText(/Result changed after approval/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Apply Patch/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Explicitly Approve/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Done Editing/i })).toBeInTheDocument()
  })

  it('updates resolution and sibling appliedResolutionIds on Apply Patch', async () => {
    const twoSuggestions = [
      { ...mockSuggestions[0], id: 'sug-1', resolutionId: 'res-1' },
      {
        ...mockSuggestions[0],
        id: 'sug-2',
        collisionKey: 'helper-Function',
        collision: { name: 'helper', kind: 'Function', line: 50 },
        resolutionId: 'res-2',
      },
    ]
    const approvedOne = { id: 'res-1', status: 'approved', approvalStatus: 'approved', validationStatus: 'not_run' }
    const approvedTwo = { id: 'res-2', status: 'approved', approvalStatus: 'approved', validationStatus: 'not_run' }
    const appliedOne = { id: 'res-1', status: 'applied', approvalStatus: 'approved', validationStatus: 'passed' }

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: twoSuggestions, meta: { total: 2, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/resolutions') && !urlStr.includes('/apply')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [approvedOne, approvedTwo] }),
        })
      }
      if (urlStr.includes('/api/resolutions/res-1/apply')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: appliedOne,
            postApplyHash: 'abc123',
            appliedResolutionIds: ['res-1', 'res-2'],
          }),
        })
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    const applyBtn = await screen.findByRole('button', { name: /Apply Patch/i })
    fireEvent.click(applyBtn)

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Revert Applied Patch/i })).toBeInTheDocument()
    })

    // Select sibling conflict from the left list — it must also reflect applied state.
    fireEvent.click(screen.getByRole('tab', { name: /helper/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Revert Applied Patch/i })).toBeInTheDocument()
    })
  })

  it('updates sibling revertedResolutionIds on Revert Applied Patch', async () => {
    const twoSuggestions = [
      { ...mockSuggestions[0], id: 'sug-1', resolutionId: 'res-1' },
      {
        ...mockSuggestions[0],
        id: 'sug-2',
        collisionKey: 'helper-Function',
        collision: { name: 'helper', kind: 'Function', line: 50 },
        resolutionId: 'res-2',
      },
    ]
    const appliedOne = { id: 'res-1', status: 'applied', approvalStatus: 'approved', validationStatus: 'not_run', postApplyHash: 'h1' }
    const appliedTwo = { id: 'res-2', status: 'applied', approvalStatus: 'approved', validationStatus: 'not_run', postApplyHash: 'h1' }
    const revertedOne = { id: 'res-1', status: 'reverted', approvalStatus: 'expired', validationStatus: 'not_run' }

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: twoSuggestions, meta: { total: 2, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/resolutions/res-1/revert')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: revertedOne,
            analysisReanchored: true,
            revertedResolutionIds: ['res-1', 'res-2'],
          }),
        })
      }
      if (urlStr.includes('/api/resolutions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [appliedOne, appliedTwo] }),
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    fireEvent.click(await screen.findByRole('button', { name: /Revert Applied Patch/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Confirm Rollback/i }))
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Resolve again/i })).toBeInTheDocument()
    })

    const helperTab = screen.getByRole('tab', { name: /helper/i })
    expect(helperTab).toHaveTextContent('Reverted')
    fireEvent.click(helperTab)
    expect(await screen.findByRole('button', { name: /Resolve again/i })).toBeInTheDocument()
    expect(screen.getByText(/Result — Previous proposal, not on disk/i)).toBeInTheDocument()
  })

  it('renders reverted conflict with reset steps, Previous proposal label, and Resolve again flow', async () => {
    const sugWithCode = [
      {
        ...mockSuggestions[0],
        resolution: {
          ...mockSuggestions[0].resolution,
          suggested_code: 'function calculate(x) { return x; }',
        },
      },
    ]
    const revertedRes = {
      id: 'res-1',
      suggestionId: 'sug-1',
      regionId: '0',
      status: 'reverted',
      approvalStatus: 'approved',
      validationStatus: 'not_run',
      replacement: 'function calculate(x) { return x; }',
    }
    const freshRes = {
      id: 'res-2',
      suggestionId: 'sug-1',
      regionId: '0',
      status: 'proposed',
      approvalStatus: 'none',
      validationStatus: 'not_run',
      replacement: 'function calculate(x) { return x; }',
      previewDiff: '',
    }

    let created = false
    globalThis.fetch = vi.fn((url, init) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: sugWithCode, meta: { total: 1, failed: 0 } }),
        })
      }
      if (urlStr.endsWith('/api/resolutions') && init?.method === 'POST') {
        created = true
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({ success: true, data: freshRes }),
        })
      }
      if (urlStr.includes('/api/resolutions/res-2/preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: { ...freshRes, status: 'previewed', previewDiff: '@@ -1 +1 @@\n-old\n+new' },
          }),
        })
      }
      if (urlStr.includes('/api/resolutions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [created ? freshRes : revertedRes] }),
        })
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    const { container } = render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    const resolveAgainBtn = await screen.findByRole('button', { name: /Resolve again/i })
    expect(screen.getAllByText('Reverted').length).toBeGreaterThan(0)
    expect(screen.getByText(/Result — Previous proposal, not on disk/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Preview Diff/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Explicitly Approve/i })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Apply Patch/i })).not.toBeInTheDocument()

    // All 4 steps must be reset (upcoming) after revert.
    const steps = container.querySelectorAll('.resolve-step')
    expect(steps).toHaveLength(4)
    steps.forEach((step) => expect(step.className).toContain('step-upcoming'))

    fireEvent.click(resolveAgainBtn)

    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/resolutions'),
        expect.objectContaining({ method: 'POST' })
      )
    })

    // Fresh proposal starts at Preview with no approval.
    expect(await screen.findByRole('button', { name: /Preview Diff/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Explicitly Approve/i })).toBeDisabled()
    expect(screen.queryByRole('button', { name: /Resolve again/i })).not.toBeInTheDocument()
    expect(container.querySelector('.resolve-step')?.className).toContain('step-active')
  })

  it('warns before refreshing analysis when another conflict in the same file has approval', async () => {
    const twoSameFile = [
      {
        ...mockSuggestions[0],
        id: 'sug-1',
        resolutionId: 'res-1',
        collision: { name: 'firstFn', kind: 'Function', line: 10 },
      },
      {
        ...mockSuggestions[0],
        id: 'sug-2',
        collisionKey: 'secondFn-Function',
        resolutionId: 'res-2',
        collision: { name: 'secondFn', kind: 'Function', line: 40 },
      },
    ]
    const staleRes = { id: 'res-1', status: 'stale', approvalStatus: 'expired', validationStatus: 'not_run' }
    const approvedSibling = { id: 'res-2', status: 'approved', approvalStatus: 'approved', validationStatus: 'not_run' }

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: twoSameFile, meta: { total: 2, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/resolutions')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [staleRes, approvedSibling] }) })
      }
      if (urlStr.includes('/api/analysis/refresh')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, message: 'refreshed' }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    fireEvent.click(await screen.findByRole('button', { name: /^Refresh Analysis$/i }))
    expect(await screen.findByText(/secondFn \(approved\)/i)).toBeInTheDocument()
    expect(globalThis.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/api/analysis/refresh'),
      expect.anything()
    )

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(/Refresh Analysis Anyway/i)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /^Refresh Analysis$/i }))
    fireEvent.click(await screen.findByRole('button', { name: /Refresh Analysis Anyway/i }))
    await waitFor(() => {
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/analysis/refresh'),
        expect.objectContaining({ method: 'POST' })
      )
    })
  })

  it('keeps edited replacement code visible after Preview Edited Patch', async () => {
    const sugWithCode = [
      {
        ...mockSuggestions[0],
        resolution: {
          ...mockSuggestions[0].resolution,
          suggested_code: 'function calculate(x) { return x; }',
        },
      },
    ]
    const baseRes = { id: 'res-1', status: 'proposed', approvalStatus: 'none', replacement: 'function calculate(x) { return x; }' }
    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: sugWithCode, meta: { total: 1, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/resolutions') && !urlStr.includes('/preview')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [baseRes] }) })
      }
      if (urlStr.includes('/api/resolutions/res-1/preview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: {
              ...baseRes,
              status: 'previewed',
              replacement: 'customMerged()',
              previewDiff: '@@ -1 +1 @@\n-old\n+customMerged()',
            },
            proposedContent: 'customMerged()',
          }),
        })
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    const { container } = render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    const editBtn = await screen.findByRole('button', { name: /Edit Before Approving/i })
    fireEvent.click(editBtn)
    const textarea = container.querySelector('textarea.resolution-edit-area')
    fireEvent.change(textarea, { target: { value: 'customMerged()' } })
    fireEvent.click(screen.getByRole('button', { name: /Preview Edited Patch/i }))

    await waitFor(() => {
      expect(container.querySelector('.resolve-diff-view')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /Use ours/i })).not.toBeInTheDocument()
    })

    // Return from diff preview back to Result and verify the edited replacement is shown.
    fireEvent.click(screen.getByRole('button', { name: /Back to Result/i }))
    await waitFor(() => {
      expect(container.querySelector('.ai-suggestion-block pre')?.textContent).toContain('customMerged()')
    })
  })

  it('opens inspector Context tab directly when mounted for /context', async () => {
    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: mockSuggestions, meta: { total: 1, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/prompt')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: {
              files: ['src/calc.js'],
              repositorySummary: 'Calculator module',
              estimatedTokens: 120,
              imports: ['./math'],
              functions: [],
              context: 'raw prompt text',
            },
          }),
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter initialEntries={['/context?file=src/calc.js']}>
        <Resolve initialInspectorOpen={true} initialInspectorTab="context" />
      </MemoryRouter>
    )

    await waitFor(() => expect(screen.getByText('Calculator module')).toBeInTheDocument())
    expect(screen.getByRole('tab', { name: 'Context' })).toHaveAttribute('aria-selected', 'true')
  })

  it('renders friendly empty state instead of error panel for ANALYSIS_NOT_FOUND', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({
        success: false,
        error: { code: 'ANALYSIS_NOT_FOUND', message: 'No analysis found' },
      }),
    })

    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    await waitFor(() => {
      expect(screen.getByText(/No conflict suggestions available/i)).toBeInTheDocument()
    })
    expect(screen.queryByText(/Error Loading Suggestions/i)).not.toBeInTheDocument()
  })

  it('does not trigger Apply on Enter when an interactive button has focus', async () => {
    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    const approveBtn = await screen.findByRole('button', { name: /Explicitly Approve/i })
    approveBtn.focus()
    fireEvent.keyDown(approveBtn, { key: 'Enter', code: 'Enter' })

    expect(globalThis.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/apply'),
      expect.anything()
    )
  })

  it('requires preview, approval, and a second Enter before applying from the keyboard', async () => {
    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )
    await screen.findAllByText('src/calc.js')

    // Approve and Enter must be blocked before previewing.
    expect(screen.getByRole('button', { name: /Explicitly Approve/i })).toBeDisabled()
    fireEvent.keyDown(document.body, { key: 'a', code: 'KeyA' })
    expect(await screen.findByText(/Preview this resolution first/i)).toBeInTheDocument()
    expect(globalThis.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/approve'),
      expect.anything()
    )

    fireEvent.keyDown(document.body, { key: 'Enter', code: 'Enter' })
    expect(globalThis.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/apply'),
      expect.anything()
    )

    // Preview with "p", then approve with "a".
    fireEvent.keyDown(document.body, { key: 'p', code: 'KeyP' })
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Explicitly Approve/i })).toBeEnabled()
    })

    fireEvent.keyDown(document.body, { key: 'a', code: 'KeyA' })
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Explicitly Approved/i })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: /Apply Patch/i })).toBeEnabled()
      expect(screen.getByRole('button', { name: /^Edit$/i })).toBeInTheDocument()
    })

    // First Enter only arms the confirmation; the patch is not written.
    fireEvent.keyDown(document.body, { key: 'Enter', code: 'Enter' })
    expect(globalThis.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/apply'),
      expect.anything()
    )
    expect(await screen.findByText(/Press Enter again/i)).toBeInTheDocument()

    // Second Enter applies.
    fireEvent.keyDown(document.body, { key: 'Enter', code: 'Enter' })
    await waitFor(() =>
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/resolutions/res-1/apply'),
        expect.anything()
      )
    )
  })

  it('redirects /conflicts and /treediff to /resolve keeping ?file= and hides view switcher', async () => {
    function RedirectToResolve() {
      const { search } = useLocation()
      return <Navigate to={`/resolve${search}`} replace />
    }
    function LocationProbe() {
      const location = useLocation()
      return <div data-testid="loc">{`${location.pathname}${location.search}`}</div>
    }

    for (const startPath of ['/conflicts?file=src/calc.js', '/treediff?file=src/calc.js']) {
      const { unmount } = render(
        <MemoryRouter initialEntries={[startPath]}>
          <LocationProbe />
          <Routes>
            <Route path="/conflicts" element={<RedirectToResolve />} />
            <Route path="/treediff" element={<RedirectToResolve />} />
            <Route path="/resolve" element={<Resolve />} />
          </Routes>
        </MemoryRouter>
      )

      await waitFor(() => {
        expect(screen.getByTestId('loc').textContent).toBe('/resolve?file=src/calc.js')
      })
      expect(await screen.findByRole('button', { name: /Explicitly Approve/i })).toBeInTheDocument()
      expect(screen.queryByRole('tab', { name: 'Conflicts' })).not.toBeInTheDocument()
      expect(screen.queryByRole('tab', { name: 'TreeDiff' })).not.toBeInTheDocument()
      expect(screen.queryByRole('tab', { name: 'Workspace' })).not.toBeInTheDocument()
      unmount()
    }
  })

  it('derives real function and variable names instead of synthetic region_N labels', () => {
    const sampleAnalysis = [
      {
        file: 'conflicts/sample2.py',
        repository: 'repo',
        conflictRegions: [
          {
            index: 0,
            startLine: 61,
            endLine: 110,
            ours: 'def apply_promotional_discounts(self, order):\n    return 0',
            theirs: 'def apply_promotional_discounts(self, order):\n    return 1',
          },
          {
            index: 2,
            startLine: 220,
            endLine: 310,
            ours: '        discount_amount = self._apply_voucher_pipeline(order)',
            theirs: '        discount_amount = self._apply_remote_coupons(order)',
          },
          {
            index: 3,
            startLine: 346,
            endLine: 364,
            ours: 'def dispatch_metrics_to_datadog(self, payload):\n    pass',
            theirs: 'def dispatch_metrics_to_opentelemetry(self, payload):\n    pass',
          },
          {
            index: 6,
            startLine: 481,
            endLine: 493,
            ours: 'GLOBAL_MAX_BATCH_SIZE = 500\nDEFAULT_TIMEOUT_MS = 2500\nENABLE_STRICT_VAL = True',
            theirs: 'GLOBAL_MAX_BATCH_SIZE = 1000\nDEFAULT_TIMEOUT_MS = 5000\nENABLE_STRICT_VAL = False',
          },
        ],
        ourAst: {
          functions: [
            {
              kind: 'Method',
              name: 'process_order_lifecycle',
              line: 200,
              endLine: 325,
              content:
                'def process_order_lifecycle(self, order):\n        discount_amount = self._apply_voucher_pipeline(order)',
            },
          ],
        },
        smartDiff: { collisions: [] },
      },
      {
        file: 'conflicts/sampleConflict.js',
        repository: 'repo',
        conflictRegions: [
          {
            index: 0,
            startLine: 4,
            endLine: 36,
            ours: 'function calculateCacheTTL() {}\nfunction authenticateUser(u) {}',
            theirs: 'function calculateCacheTTL() {}\nfunction authenticateUser(u) {}',
          },
        ],
        smartDiff: {
          collisions: [{ kind: 'Function', name: 'authenticateUser', line: 15 }],
        },
      },
    ]

    const makeRegionItem = (file, regionId, line) => ({
      file,
      regionId: String(regionId),
      collision: { kind: 'Region', name: `region_${regionId}`, line },
    })

    expect(getConflictDisplayName(makeRegionItem('conflicts/sample2.py', 0, 61), sampleAnalysis)).toBe(
      'apply_promotional_discounts'
    )
    expect(getConflictDisplayName(makeRegionItem('conflicts/sample2.py', 2, 220), sampleAnalysis)).toBe(
      'process_order_lifecycle'
    )
    expect(getConflictDisplayName(makeRegionItem('conflicts/sample2.py', 3, 346), sampleAnalysis)).toBe(
      'dispatch_metrics_to_datadog / dispatch_metrics_to_opentelemetry'
    )
    expect(getConflictDisplayName(makeRegionItem('conflicts/sample2.py', 6, 481), sampleAnalysis)).toBe(
      'GLOBAL_MAX_BATCH_SIZE (+2)'
    )
    expect(getConflictDisplayName(makeRegionItem('conflicts/sampleConflict.js', 0, 4), sampleAnalysis)).toBe(
      'authenticateUser'
    )
  })

  it('keeps conflict regions missing from /api/suggestions visible as No suggestion with Retry', async () => {
    const analysisWithTwoRegions = [
      {
        file: 'conflicts/sample2.py',
        repository: 'my-repo',
        conflictRegions: [
          {
            index: 0,
            startLine: 61,
            endLine: 80,
            base: '',
            ours: 'def apply_promotional_discounts(self):\n    return 1',
            theirs: 'def apply_promotional_discounts(self):\n    return 2',
          },
          {
            index: 3,
            startLine: 346,
            endLine: 364,
            base: '',
            ours: 'def dispatch_metrics_to_datadog(self):\n    return True',
            theirs: 'def dispatch_metrics_to_opentelemetry(self):\n    return False',
          },
        ],
        smartDiff: { collisions: [] },
      },
    ]
    const onlyRegion0Suggested = [
      {
        id: 'sug-r0',
        file: 'conflicts/sample2.py',
        regionId: '0',
        repository: 'my-repo',
        collisionKey: 'conflicts/sample2.py||Region|region_0|61-80',
        collision: { kind: 'Region', name: 'region_0', line: 61 },
        resolutionId: 'res-1',
        status: 'proposed',
        resolution: {
          explanation: 'Merged discounts',
          suggested_code: 'def apply_promotional_discounts(self):\n    return 3',
        },
      },
    ]

    const merged = mergeConflictsWithSuggestions(onlyRegion0Suggested, analysisWithTwoRegions)
    expect(merged).toHaveLength(2)
    expect(merged[1].status).toBe('no_suggestion')

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: onlyRegion0Suggested, meta: { total: 1, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/resolutions')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [mockResolution] }) })
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: analysisWithTwoRegions }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter>
        <Resolve />
      </MemoryRouter>
    )

    expect(await screen.findByText('0 of 2 applied')).toBeInTheDocument()
    const missingTab = screen.getByRole('tab', {
      name: /dispatch_metrics_to_datadog \/ dispatch_metrics_to_opentelemetry/i,
    })
    expect(missingTab).toHaveTextContent('No suggestion')

    fireEvent.click(missingTab)
    expect(await screen.findByText(/No suggestion available for this conflict/i)).toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/dedup/i)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    // Manual resolution remains available without AI, starting unapproved at Preview.
    expect(screen.getByRole('button', { name: /Use ours/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Use theirs/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: /Explicitly Approve/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Apply Patch/i })).toBeDisabled()
  })

  it('supports manual resolution when AI is offline and requires confirmation for empty deletion', async () => {
    const analysisAddDel = [
      {
        file: 'conflicts/del.js',
        repository: 'my-repo',
        conflictRegions: [
          {
            index: 0,
            startLine: 1,
            endLine: 5,
            base: '',
            ours: 'const removeMe = true;',
            theirs: '',
          },
        ],
        smartDiff: { collisions: [] },
      },
    ]

    let createdBody = null
    let previewedBody = null
    const manualCreated = {
      id: 'res-manual-1',
      file: 'conflicts/del.js',
      regionId: '0',
      revision: 1,
      status: 'proposed',
      approvalStatus: 'none',
      validationStatus: 'not_run',
      replacement: 'const removeMe = true;',
    }

    globalThis.fetch = vi.fn((url, init) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: analysisAddDel }) })
      }
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: false,
          status: 503,
          json: async () => ({
            success: false,
            error: { code: 'PROVIDER_UNAVAILABLE', message: 'PROVIDER_UNAVAILABLE: connection refused' },
          }),
        })
      }
      if (urlStr.endsWith('/api/resolutions') && init?.method === 'POST') {
        createdBody = JSON.parse(init.body)
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            data: { ...manualCreated, replacement: createdBody.replacement },
          }),
        })
      }
      if (urlStr.includes('/api/resolutions/res-manual-1/preview')) {
        previewedBody = JSON.parse(init.body)
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: {
              ...manualCreated,
              status: 'previewed',
              replacement: previewedBody.replacement,
              previewDiff: '@@ -1 +0,0 @@\n-const removeMe = true;',
            },
          }),
        })
      }
      if (urlStr.includes('/api/resolutions/res-manual-1/approve')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: { ...manualCreated, status: 'approved', approvalStatus: 'approved', replacement: previewedBody.replacement },
          }),
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    const { container } = render(
      <MemoryRouter>
        <Resolve />
      </MemoryRouter>
    )

    expect(await screen.findByText('AI provider is unreachable. Check the connection, then Retry.')).toBeInTheDocument()
    expect(screen.getByText('Not verified')).toBeInTheDocument()

    // Pick Use ours, then clear it to empty on a one-sided conflict — requires explicit confirmation.
    fireEvent.click(screen.getByRole('button', { name: /Use ours/i }))
    fireEvent.click(screen.getByRole('button', { name: /Edit Before Approving/i }))
    fireEvent.change(container.querySelector('textarea.resolution-edit-area'), { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /Preview Diff/i }))
    expect(await screen.findByText(/Delete all code in this conflict region/i)).toBeInTheDocument()
    expect(createdBody).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /Confirm Delete/i }))
    await waitFor(() => {
      expect(createdBody).toEqual({
        repositoryRoot: 'my-repo',
        file: 'conflicts/del.js',
        regionId: '0',
        replacement: '',
      })
      expect(previewedBody.replacement).toBe('')
    })
    expect(screen.getByRole('button', { name: /Explicitly Approve/i })).toBeEnabled()
    expect(screen.getByText('Not verified')).toBeInTheDocument()
  })

  it('computes changed lines between Ours and Theirs when Base is empty, and against Base when present', () => {
    const noBase = computeChangedLines('a\nb\nc', 'a\nx\nc', '')
    expect(Array.from(noBase.oursChanged)).toEqual([1])
    expect(Array.from(noBase.theirsChanged)).toEqual([1])

    const withBase = computeChangedLines('a\nb\nc', 'a\nb\nd', 'a\nold\nc')
    expect(Array.from(withBase.oursChanged)).toEqual([1])
    expect(Array.from(withBase.theirsChanged)).toEqual([1, 2])
  })

  it('syncs scroll position between Ours and Theirs and highlights changed lines', async () => {
    const diffAnalysis = [
      {
        file: 'src/calc.js',
        repository: 'my-repo',
        conflictRegions: [
          {
            index: 0,
            startLine: 10,
            endLine: 14,
            base: '',
            ours: 'const a = 1;\nconst b = 2;\nconst c = 3;',
            theirs: 'const a = 1;\nconst b = 99;\nconst c = 3;',
          },
        ],
        smartDiff: {
          collisions: [
            {
              kind: 'Function',
              name: 'calculate',
              line: 42,
              base_content: '',
              our_content: 'const a = 1;\nconst b = 2;\nconst c = 3;',
              their_content: 'const a = 1;\nconst b = 99;\nconst c = 3;',
            },
          ],
        },
      },
    ]

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: mockSuggestions, meta: { total: 1, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/resolutions')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [mockResolution] }) })
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: diffAnalysis }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    const originalRaf = window.requestAnimationFrame
    window.requestAnimationFrame = (cb) => {
      cb(0)
      return 0
    }

    try {
      const { container } = render(
        <MemoryRouter>
          <Resolve />
        </MemoryRouter>
      )

      const oursPane = await screen.findByTestId('ours-scroll-pane')
      const theirsPane = screen.getByTestId('theirs-scroll-pane')

      expect(container.querySelectorAll('.resolve-code-row-changed-ours')).toHaveLength(1)
      expect(container.querySelectorAll('.resolve-code-row-changed-theirs')).toHaveLength(1)

      oursPane.scrollTop = 120
      oursPane.scrollLeft = 24
      fireEvent.scroll(oursPane)
      expect(theirsPane.scrollTop).toBe(120)
      expect(theirsPane.scrollLeft).toBe(24)

      theirsPane.scrollTop = 64
      theirsPane.scrollLeft = 8
      fireEvent.scroll(theirsPane)
      expect(oursPane.scrollTop).toBe(64)
      expect(oursPane.scrollLeft).toBe(8)
    } finally {
      window.requestAnimationFrame = originalRaf
    }
  })

  it('shows conflicts from /api/analysis immediately with Generating state and isolates failed suggestions', async () => {
    const analysisTwo = [
      {
        file: 'conflicts/sample2.py',
        repository: 'my-repo',
        conflictRegions: [
          {
            index: 0,
            startLine: 61,
            endLine: 80,
            base: '',
            ours: 'def first_fn():\n    return 1',
            theirs: 'def first_fn():\n    return 2',
          },
          {
            index: 1,
            startLine: 144,
            endLine: 160,
            base: '',
            ours: 'def second_fn():\n    return 3',
            theirs: 'def second_fn():\n    return 4',
          },
        ],
        smartDiff: { collisions: [] },
      },
    ]

    let resolveSuggestions
    const pendingSuggestions = new Promise((resolve) => {
      resolveSuggestions = resolve
    })

    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return pendingSuggestions
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: analysisTwo }) })
      }
      if (urlStr.includes('/api/resolutions')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [mockResolution] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter initialEntries={['/resolve?file=conflicts/sample2.py&region=1']}>
        <Resolve />
      </MemoryRouter>
    )

    // Both conflicts render immediately while /api/suggestions is still pending,
    // and ?region=1 selects second_fn directly.
    const secondTab = await screen.findByRole('tab', { name: /second_fn/i })
    expect(secondTab).toHaveAttribute('aria-selected', 'true')
    expect(secondTab).toHaveAttribute('title', 'second_fn')
    expect(secondTab).toHaveTextContent('Generating')
    expect(screen.getByText(/Generating suggestion/i)).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /first_fn/i })).toHaveTextContent('Generating')

    // Now resolve suggestions: region 0 succeeds, region 1 fails.
    resolveSuggestions({
      ok: true,
      json: async () => ({
        success: true,
        data: [
          {
            id: 'sug-r0',
            file: 'conflicts/sample2.py',
            regionId: '0',
            repository: 'my-repo',
            collisionKey: 'k0',
            collision: { kind: 'Region', name: 'region_0', line: 61 },
            resolutionId: 'res-1',
            status: 'proposed',
            resolution: { explanation: 'Merged first_fn', suggested_code: 'def first_fn():\n    return 5' },
          },
          {
            id: 'sug-r1',
            file: 'conflicts/sample2.py',
            regionId: '1',
            repository: 'my-repo',
            collisionKey: 'k1',
            collision: { kind: 'Region', name: 'region_1', line: 144 },
            status: 'failed',
            errorCode: 'TIMEOUT',
            errorMessage: 'Model timed out',
          },
        ],
        meta: { total: 2, failed: 1, retryable: true },
      }),
    })

    // Region 1 remains selected and shows its failure without blocking region 0.
    expect(await screen.findByText(/Generation failed:/i)).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: /second_fn/i })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: /first_fn/i })).toHaveTextContent('Proposed')

    fireEvent.click(screen.getByRole('tab', { name: /first_fn/i }))
    expect(await screen.findByRole('button', { name: /Preview Diff/i })).toBeEnabled()
  })

  it('shows empty filter state and Clear filters instead of falling back to first item', async () => {
    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )
    await screen.findAllByText('src/calc.js')

    fireEvent.change(screen.getByLabelText('Filter conflicts'), { target: { value: 'does-not-exist' } })
    expect(screen.getByText('No conflict matches the current filter.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Explicitly Approve/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(screen.getByRole('button', { name: /Explicitly Approve/i })).toBeInTheDocument()
  })

  it('rejects empty replacement edits client-side before calling preview', async () => {
    const sugWithCode = [
      {
        ...mockSuggestions[0],
        resolution: {
          ...mockSuggestions[0].resolution,
          suggested_code: 'function calculate(x) { return x; }',
        },
        verification: { score: 90, status: 'verified', findings: [] },
      },
    ]
    const baseRes = {
      id: 'res-1',
      status: 'proposed',
      approvalStatus: 'none',
      replacement: 'function calculate(x) { return x; }',
    }
    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: sugWithCode, meta: { total: 1, failed: 0 } }),
        })
      }
      if (urlStr.includes('/api/resolutions') && !urlStr.includes('/preview')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [baseRes] }) })
      }
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    const { container } = render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    fireEvent.click(await screen.findByRole('button', { name: /Edit Before Approving/i }))
    const textarea = container.querySelector('textarea.resolution-edit-area')
    fireEvent.change(textarea, { target: { value: '' } })
    fireEvent.click(screen.getByRole('button', { name: /Preview Edited Patch/i }))

    expect(await screen.findByText(/Empty replacement is only supported when one side/i)).toBeInTheDocument()
    expect(screen.getByText('Not verified')).toBeInTheDocument()
    expect(globalThis.fetch).not.toHaveBeenCalledWith(
      expect.stringContaining('/preview'),
      expect.anything()
    )
  })

  it('formats Go time.Duration nanoseconds accurately', () => {
    expect(formatDuration(0)).toBe('—')
    expect(formatDuration(500_000)).toBe('<1 ms')
    expect(formatDuration(25_000_000)).toBe('25 ms')
    expect(formatDuration(2_500_000_000)).toBe('2.50 s')
  })

  it('toggles keyboard shortcuts popover behind ? button and hides run ID', async () => {
    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/suggestions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: mockSuggestions,
            meta: { total: 1, failed: 0, runId: 'run-secret-123' },
          }),
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter>
        <Suggestions />
      </MemoryRouter>
    )

    await screen.findAllByText('src/calc.js')
    expect(screen.queryByText(/run-secret-123/i)).not.toBeInTheDocument()

    const helpBtn = screen.getByRole('button', { name: 'Keyboard shortcuts' })
    expect(helpBtn).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(helpBtn)
    expect(helpBtn).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument()
    fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).not.toBeInTheDocument()
  })

})
