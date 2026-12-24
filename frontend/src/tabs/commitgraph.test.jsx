import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import Commitgraph from './commitgraph'

const mockGraph = {
  nodes: [
    {
      data: {
        id: 'file__orders_py',
        label: 'orders.py',
        kind: 'file',
        status: 'file',
      },
    },
    {
      data: {
        id: 'file__orders_py__orders_py_Engine_Method_entry_(self)',
        label: 'Method: entry (L5)',
        kind: 'Method',
        status: 'unchanged',
        parent: 'file__orders_py',
        line: 5,
      },
    },
    {
      data: {
        id: 'file__orders_py__orders_py_Engine_Method_handle_(self)',
        label: 'Method: handle (L15)',
        kind: 'Method',
        status: 'unchanged',
        parent: 'file__orders_py',
        line: 15,
      },
    },
    {
      data: {
        id: 'file__orders_py__orders_py_Engine_Method_process_order_(self)',
        label: 'Method: process_order (L30)',
        kind: 'Method',
        status: 'collision',
        parent: 'file__orders_py',
        line: 30,
        base_code: 'def process_order(self):\n    return 1',
        our_code: 'def process_order(self):\n    return self.validate_cart()',
        their_code: 'def process_order(self):\n    return self.validate_cart() + 1',
      },
    },
    {
      data: {
        id: 'file__orders_py__orders_py_Engine_Method_validate_cart_(self)',
        label: 'Method: validate_cart (L60)',
        kind: 'Method',
        status: 'unchanged',
        parent: 'file__orders_py',
        line: 60,
      },
    },
    {
      data: {
        id: 'file__orders_py__orders_py_Engine_Method_check_sku_(self)',
        label: 'Method: check_sku (L80)',
        kind: 'Method',
        status: 'updated',
        parent: 'file__orders_py',
        line: 80,
        our_code: 'def check_sku(self): return True',
      },
    },
    {
      data: {
        id: 'file__orders_py__orders_py_Engine_Method_leaf_hash_(self)',
        label: 'Method: leaf_hash (L100)',
        kind: 'Method',
        status: 'added',
        parent: 'file__orders_py',
        line: 100,
        our_code: 'def leaf_hash(self): return "h"',
      },
    },
    {
      data: {
        id: 'file__orders_py__orders_py_Variable_MAX_RETRIES',
        label: 'Variable: MAX_RETRIES (L2)',
        kind: 'Variable',
        status: 'collision',
        parent: 'file__orders_py',
        line: 2,
        our_code: 'MAX_RETRIES = 3',
        their_code: 'MAX_RETRIES = 5',
      },
    },
  ],
  edges: [
    {
      data: {
        id: 'e_entry_handle',
        source: 'file__orders_py__orders_py_Engine_Method_entry_(self)',
        target: 'file__orders_py__orders_py_Engine_Method_handle_(self)',
        type: 'CALLS',
      },
    },
    {
      data: {
        id: 'e_handle_process',
        source: 'file__orders_py__orders_py_Engine_Method_handle_(self)',
        target: 'file__orders_py__orders_py_Engine_Method_process_order_(self)',
        type: 'CALLS',
      },
    },
    {
      data: {
        id: 'e_process_validate',
        source: 'file__orders_py__orders_py_Engine_Method_process_order_(self)',
        target: 'file__orders_py__orders_py_Engine_Method_validate_cart_(self)',
        type: 'CALLS',
      },
    },
    {
      data: {
        id: 'e_validate_check',
        source: 'file__orders_py__orders_py_Engine_Method_validate_cart_(self)',
        target: 'file__orders_py__orders_py_Engine_Method_check_sku_(self)',
        type: 'CALLS',
      },
    },
    {
      data: {
        id: 'e_check_leaf',
        source: 'file__orders_py__orders_py_Engine_Method_check_sku_(self)',
        target: 'file__orders_py__orders_py_Engine_Method_leaf_hash_(self)',
        type: 'CALLS',
      },
    },
  ],
}

const mockAnalysis = [
  {
    file: 'orders.py',
    conflictRegions: [
      {
        index: 0,
        startLine: 2,
        endLine: 2,
        base: 'MAX_RETRIES = 2',
        ours: 'MAX_RETRIES = 3',
        theirs: 'MAX_RETRIES = 5',
        hasBase: true,
      },
      {
        index: 2,
        startLine: 30,
        endLine: 35,
        base: 'return 1',
        ours: 'return self.validate_cart()',
        theirs: 'return self.validate_cart() + 1',
        hasBase: true,
      },
    ],
    smartDiff: {
      collisions: [
        {
          type: 'COLLISION',
          kind: 'Method',
          name: 'process_order',
          line: 30,
          file: 'orders.py',
          identity: 'orders.py|Engine|Method|process_order|(self)',
        },
        {
          type: 'COLLISION',
          kind: 'Variable',
          name: 'MAX_RETRIES',
          line: 2,
          file: 'orders.py',
          identity: 'orders.py||Variable|MAX_RETRIES|',
        },
      ],
    },
    ourAst: {
      functions: [
        {
          file: 'orders.py',
          scope: 'Engine',
          kind: 'Method',
          name: 'process_order',
          line: 30,
          endLine: 40,
          signature: '(self)',
          content: 'def process_order(self):\n    return self.validate_cart()',
        },
        {
          file: 'orders.py',
          scope: 'Engine',
          kind: 'Method',
          name: 'validate_cart',
          line: 60,
          endLine: 68,
          signature: '(self)',
          content: 'def validate_cart(self):\n    return self.check_sku()',
        },
      ],
      variables: [],
    },
  },
]

function renderGraph(initialEntry = '/commitgraph') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <Commitgraph />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  globalThis.fetch = vi.fn((url) => {
    const urlStr = String(url)
    if (urlStr.includes('/api/analysis')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: mockAnalysis }),
      })
    }
    if (urlStr.includes('/api/graph')) {
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: mockGraph }),
      })
    }
    return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) })
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  document.documentElement.classList.remove('graph-active')
  document.body.classList.remove('graph-active')
})

describe('Commitgraph Tab', () => {
  it('shows direct callers left, selected conflict middle, callees right at depth 1 by default', async () => {
    renderGraph()

    await waitFor(() => expect(screen.getByText('Dependency Graph')).toBeInTheDocument())
    expect(document.body.classList.contains('graph-active')).toBe(true)

    const callersCol = screen.getByLabelText('Callers')
    const centerCol = screen.getByLabelText('Selected function')
    const calleesCol = screen.getByLabelText('Callees')

    // Depth 1: handle -> process_order -> validate_cart
    expect(within(callersCol).getByText('handle')).toBeInTheDocument()
    expect(within(centerCol).getByText('process_order')).toBeInTheDocument()
    expect(within(calleesCol).getByText('validate_cart')).toBeInTheDocument()

    // Depth 2 and 3 nodes are hidden at default depth 1
    expect(within(callersCol).queryByText('entry')).not.toBeInTheDocument()
    expect(within(calleesCol).queryByText('check_sku')).not.toBeInTheDocument()
    expect(within(calleesCol).queryByText('leaf_hash')).not.toBeInTheDocument()

    // Status shown with explicit text labels
    expect(within(centerCol).getByText('Conflict')).toBeInTheDocument()
    expect(within(callersCol).getByText('Unchanged')).toBeInTheDocument()
    expect(within(calleesCol).getByText('Unchanged')).toBeInTheDocument()
  })

  it('expands callers and callees with depth control 1-3', async () => {
    renderGraph()

    await waitFor(() => expect(screen.getByLabelText('Selected function')).toBeInTheDocument())

    const depthGroup = screen.getByRole('group', { name: /Call depth/i })
    fireEvent.click(within(depthGroup).getByRole('button', { name: '2' }))

    const callersCol = screen.getByLabelText('Callers')
    const calleesCol = screen.getByLabelText('Callees')
    expect(within(callersCol).getByText('entry')).toBeInTheDocument()
    expect(within(calleesCol).getByText('check_sku')).toBeInTheDocument()
    expect(within(calleesCol).getByText('Updated')).toBeInTheDocument()
    expect(within(calleesCol).queryByText('leaf_hash')).not.toBeInTheDocument()

    fireEvent.click(within(depthGroup).getByRole('button', { name: '3' }))
    expect(within(calleesCol).getByText('leaf_hash')).toBeInTheDocument()
    expect(within(calleesCol).getByText('Added')).toBeInTheDocument()
  })

  it('renders side panel details and exact Open in Resolve link', async () => {
    renderGraph()

    const panel = await screen.findByRole('region', { name: /Function details/i })
    expect(within(panel).getByText('process_order')).toBeInTheDocument()
    expect(within(panel).getByText('Conflict')).toBeInTheDocument()
    expect(within(panel).getByText('Engine')).toBeInTheDocument()
    expect(within(panel).getByText('(self)')).toBeInTheDocument()
    expect(within(panel).getByText('orders.py')).toBeInTheDocument()
    expect(within(panel).getByText(/1 caller · 1 callee/)).toBeInTheDocument()

    const resolveLink = within(panel).getByRole('link', { name: /Open in Resolve/i })
    expect(resolveLink).toHaveAttribute('href', '/resolve?file=orders.py&region=2')

    // Click callee to inspect it in side panel
    const calleesCol = screen.getByLabelText('Callees')
    fireEvent.click(within(calleesCol).getByRole('button', { name: /validate_cart/i }))
    expect(within(panel).getByRole('heading', { name: 'validate_cart' })).toBeInTheDocument()
    expect(within(panel).getByText('Unchanged')).toBeInTheDocument()
    expect(
      within(panel).getByRole('button', { name: /Center graph on this function/i }),
    ).toBeInTheDocument()
  })

  it('shows a clear empty state when selected conflict has no connections', async () => {
    renderGraph()

    await waitFor(() => expect(screen.getByLabelText('Selected conflict')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Selected conflict'), {
      target: { value: 'file__orders_py__orders_py_Variable_MAX_RETRIES' },
    })

    expect(screen.getByText('No callers or callees found')).toBeInTheDocument()
    expect(screen.getByText(/MAX_RETRIES/i, { selector: 'strong' })).toBeInTheDocument()

    const panel = screen.getByRole('region', { name: /Function details/i })
    const resolveLink = within(panel).getByRole('link', { name: /Open in Resolve/i })
    expect(resolveLink).toHaveAttribute('href', '/resolve?file=orders.py&region=0')
  })

  it('falls back gracefully when /api/analysis fails and releases scroll lock on unmount', async () => {
    globalThis.fetch = vi.fn((url) => {
      const urlStr = String(url)
      if (urlStr.includes('/api/analysis')) {
        return Promise.resolve({
          ok: false,
          status: 500,
          json: async () => ({ success: false, error: { message: 'boom' } }),
        })
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: mockGraph }),
      })
    })

    const { unmount } = renderGraph()
    const panel = await screen.findByRole('region', { name: /Function details/i })
    const resolveLink = within(panel).getByRole('link', { name: /Open in Resolve/i })
    expect(resolveLink).toHaveAttribute('href', '/resolve?file=orders.py&collision=process_order')

    unmount()
    expect(document.body.classList.contains('graph-active')).toBe(false)
  })
})
