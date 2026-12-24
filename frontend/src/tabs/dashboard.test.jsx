import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import Dashboard from './dashboard'

beforeEach(() => {
  globalThis.fetch = vi.fn((url) => {
    const u = String(url)
    if (u.includes('/api/repository')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: { name: 'demo', currentBranch: 'main', incomingBranch: 'unknown' } }),
      })
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Dashboard / Overview', () => {
  it('renders plain Overview heading without a hardcoded name, unknown arrow, Refresh button, or emoji', async () => {
    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>
    )
    await waitFor(() => expect(screen.getByText('Merge Analysis Overview')).toBeInTheDocument())
    expect(screen.queryByText(/Mahak/)).toBeNull()
    expect(screen.queryByText(/unknown/i)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Refresh Analysis/i })).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u)
    expect(screen.getByRole('link', { name: 'Open Compare' })).toHaveAttribute('href', '/compare')
  })

  it('renders single summary line, View button, hides Open row badges, and links Resolve to exact conflict', async () => {
    globalThis.fetch = vi.fn((url) => {
      const u = String(url)
      if (u.includes('/api/repository')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: { name: 'demo', currentBranch: 'keshav', incomingBranch: 'main' } }),
        })
      }
      if (u.includes('/api/analysis')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                file: 'conflicts/sample2.py',
                conflictRegions: [
                  {
                    index: 0,
                    startLine: 61,
                    ours: 'def apply_discounts(self):\n    pass',
                    theirs: 'def apply_discounts(self):\n    return 1',
                  },
                  {
                    index: 1,
                    startLine: 144,
                    ours: 'def capture_payment(self):\n    pass',
                    theirs: 'def capture_payment(self):\n    return 2',
                  },
                  {
                    index: 2,
                    startLine: 220,
                    ours: 'def finalize_order(self):\n    pass',
                    theirs: 'def finalize_order(self):\n    return 3',
                  },
                ],
                smartDiff: {
                  collisions: [],
                  our_changes: [{ name: 'a' }],
                  their_changes: [{ name: 'b' }],
                },
              },
              {
                file: 'conflicts/sampleConflict.js',
                conflictRegions: [
                  {
                    index: 0,
                    startLine: 4,
                    ours: 'function auth() { return 1; }',
                    theirs: 'function auth() { return 2; }',
                  },
                ],
                smartDiff: { collisions: [], our_changes: [], their_changes: [] },
              },
            ],
          }),
        })
      }
      if (u.includes('/api/resolutions')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: 'res-old',
                file: 'conflicts/sample2.py',
                regionId: '0',
                status: 'reverted',
                createdAt: '2026-12-23T10:00:00Z',
              },
              {
                id: 'res-new',
                file: 'conflicts/sample2.py',
                regionId: '0',
                status: 'proposed',
                createdAt: '2026-12-23T10:05:00Z',
              },
              {
                id: 'res-1',
                file: 'conflicts/sample2.py',
                regionId: '1',
                status: 'applied',
                validationStatus: 'passed',
                createdAt: '2026-12-23T10:01:00Z',
              },
            ],
          }),
        })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
    })

    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>
    )

    expect(await screen.findByText('2 files · 4 conflicts · 1 applied')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Refresh Analysis/i })).not.toBeInTheDocument()

    const filesTable = screen.getByLabelText('Conflicted files')
    expect(within(filesTable).queryByText('Changes')).not.toBeInTheDocument()
    expect(within(filesTable).queryByText('Ours / Theirs')).not.toBeInTheDocument()
    expect(within(filesTable).queryByText('Risk')).not.toBeInTheDocument()
    expect(within(filesTable).queryByText('2 files')).not.toBeInTheDocument()
    expect(within(filesTable).queryByText('Open')).not.toBeInTheDocument()

    const viewLinks = within(filesTable).getAllByRole('link', { name: 'View' })
    expect(viewLinks).toHaveLength(2)
    expect(viewLinks[0]).toHaveAttribute('href', '/resolve?file=conflicts%2Fsample2.py')
    expect(viewLinks[1]).toHaveAttribute('href', '/resolve?file=conflicts%2FsampleConflict.js')

    const conflictsPanel = screen.getByLabelText('Conflicts list')
    expect(within(conflictsPanel).getByText('apply_discounts')).toBeInTheDocument()
    expect(within(conflictsPanel).getByText('Proposed')).toBeInTheDocument()
    expect(within(conflictsPanel).queryByText('Reverted')).not.toBeInTheDocument()
    expect(within(conflictsPanel).queryByText('Open')).not.toBeInTheDocument()
    expect(within(conflictsPanel).queryByText('3 open')).not.toBeInTheDocument()

    const resolveLinks = within(conflictsPanel).getAllByRole('link', { name: 'Resolve' })
    expect(resolveLinks).toHaveLength(3)
    expect(resolveLinks[0]).toHaveAttribute('href', '/resolve?file=conflicts%2Fsample2.py&region=0')
    expect(resolveLinks[1]).toHaveAttribute('href', '/resolve?file=conflicts%2Fsample2.py&region=2')
    expect(resolveLinks[2]).toHaveAttribute('href', '/resolve?file=conflicts%2FsampleConflict.js&region=0')
  })

  it('reloads Overview data when the top bar dispatches ci:refresh-analysis', async () => {
    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>
    )
    await waitFor(() => expect(screen.getByText('Merge Analysis Overview')).toBeInTheDocument())
    const initialCalls = globalThis.fetch.mock.calls.filter(([u]) => String(u).includes('/api/analysis')).length
    expect(initialCalls).toBe(1)

    act(() => {
      window.dispatchEvent(new CustomEvent('ci:refresh-analysis'))
    })

    await waitFor(() => {
      const calls = globalThis.fetch.mock.calls.filter(([u]) => String(u).includes('/api/analysis')).length
      expect(calls).toBe(2)
    })
  })
})
