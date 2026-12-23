import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import Navbar from './navbar'

beforeEach(() => {
  globalThis.fetch = vi.fn(() =>
    Promise.resolve({
      ok: true,
      json: async () => ({
        success: true,
        data: { name: 'my-project', currentBranch: 'fix/conflicts' },
      }),
    })
  )
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('Navbar', () => {
  it('renders Commitment-Issues brand name and never old MergeSolver', () => {
    render(
      <MemoryRouter>
        <Navbar />
      </MemoryRouter>
    )
    expect(screen.getByText('Commitment-Issues')).toBeInTheDocument()
    expect(screen.queryByText(/MergeSolver/i)).toBeNull()
  })

  it('renders top-bar navigation links in order without a sidebar toggle', () => {
    render(
      <MemoryRouter initialEntries={['/resolve']}>
        <Navbar />
      </MemoryRouter>
    )
    const links = screen.getAllByRole('link').map((el) => el.textContent)
    expect(links).toEqual(['Commitment-Issues', 'Overview', 'Resolve', 'Graph', 'Compare', 'History'])
    expect(screen.queryByRole('button', { name: /Toggle navigation menu/i })).toBeNull()
    expect(screen.getByRole('link', { name: 'Resolve' })).toHaveClass('active')
  })

  it('highlights Resolve on legacy Resolve sub-routes', () => {
    render(
      <MemoryRouter initialEntries={['/context?file=src/app.js']}>
        <Navbar />
      </MemoryRouter>
    )
    expect(screen.getByRole('link', { name: 'Resolve' })).toHaveClass('active')
  })

  it('displays fetched repository and branch name', async () => {
    render(
      <MemoryRouter>
        <Navbar />
      </MemoryRouter>
    )
    await waitFor(() => {
      expect(screen.getByText('my-project')).toBeInTheDocument()
      expect(screen.getByText('fix/conflicts')).toBeInTheDocument()
    })
  })
})
