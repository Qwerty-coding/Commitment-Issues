import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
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
  it('renders plain Overview heading without a hardcoded name or emoji', async () => {
    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>
    )
    await waitFor(() => expect(screen.getByText('Merge Analysis Overview')).toBeInTheDocument())
    expect(screen.queryByText(/Mahak/)).toBeNull()
    expect(screen.queryByText(/unknown/i)).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u)
    expect(screen.getByRole('link', { name: 'Open Compare' })).toHaveAttribute('href', '/compare')
  })

  it('renders KPI counts, conflicted files table, real symbol names, and omits missing Risk data', async () => {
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
                ],
                smartDiff: {
                  collisions: [],
                  our_changes: [{ name: 'a' }],
                  their_changes: [{ name: 'b' }, { name: 'c' }],
                },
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

    expect(await screen.findByText('apply_discounts')).toBeInTheDocument()
    expect(screen.queryByText('region_0')).not.toBeInTheDocument()
    expect(screen.queryByText('Risk')).not.toBeInTheDocument()
    expect(screen.queryByText(/High-Impact/i)).not.toBeInTheDocument()
    expect(screen.getByText('Proposed')).toBeInTheDocument()
    expect(screen.queryByText('Reverted')).not.toBeInTheDocument()
    const summary = screen.getByLabelText('Merge summary')
    expect(within(summary).getByText('1 / 2')).toBeInTheDocument()
    const filesTable = screen.getByLabelText('Conflicted files')
    expect(within(filesTable).getByText('Ours / Theirs')).toBeInTheDocument()
    expect(within(filesTable).getAllByText('1 / 2')).toHaveLength(2)
    expect(screen.getByRole('link', { name: 'Open' })).toHaveAttribute(
      'href',
      '/resolve?file=conflicts%2Fsample2.py',
    )
    expect(screen.getByRole('link', { name: 'Resolve' })).toHaveAttribute(
      'href',
      '/resolve?file=conflicts%2Fsample2.py',
    )
  })
})
