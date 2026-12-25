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

  it('shows side-by-side Ours vs Theirs diff when selected conflict has no connections', async () => {
    renderGraph()

    await waitFor(() => expect(screen.getByLabelText('Selected conflict')).toBeInTheDocument())
    fireEvent.change(screen.getByLabelText('Selected conflict'), {
      target: { value: 'file__orders_py__orders_py_Variable_MAX_RETRIES' },
    })

    expect(screen.queryByText('No callers or callees found')).not.toBeInTheDocument()
    const diffRegion = screen.getByRole('region', { name: /Ours vs Theirs diff/i })
    expect(within(diffRegion).getByText('MAX_RETRIES = 3')).toBeInTheDocument()
    expect(within(diffRegion).getByText('MAX_RETRIES = 5')).toBeInTheDocument()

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

  it('lists methods for a selected class with status and centers graph on click', async () => {
    const classGraph = {
      nodes: [
        { data: { id: 'file__orders_py', label: 'orders.py', kind: 'file', status: 'file' } },
        {
          data: {
            id: 'cls_engine',
            label: 'Class: OrderEngine (L10)',
            kind: 'Class',
            status: 'collision',
            parent: 'file__orders_py',
            line: 10,
            scope: '',
            our_code: 'class OrderEngine:\n  pass',
            their_code: 'class OrderEngine:\n  x = 1',
          },
        },
        {
          data: {
            id: 'm_process',
            label: 'Method: process_order (L42)',
            kind: 'Method',
            status: 'collision',
            parent: 'file__orders_py',
            line: 42,
            scope: 'OrderEngine',
            our_code: 'def process_order(self): return 1',
            their_code: 'def process_order(self): return 2',
          },
        },
        {
          data: {
            id: 'm_discount',
            label: 'Method: apply_discount (L86)',
            kind: 'Method',
            status: 'collision',
            signature_changed: true,
            signature: '(self, order) → (self, order, ctx=None)',
            parent: 'file__orders_py',
            line: 86,
            scope: 'OrderEngine',
            our_code: 'def apply_discount(self, order): return 0',
            their_code: 'def apply_discount(self, order, ctx=None): return 1',
          },
        },
        {
          data: {
            id: 'm_validate',
            label: 'Method: validate (L120)',
            kind: 'Method',
            status: 'unchanged',
            parent: 'file__orders_py',
            line: 120,
            scope: 'OrderEngine',
          },
        },
      ],
      edges: [
        { data: { id: 'e1', source: 'm_process', target: 'm_discount', type: 'CALLS' } },
        { data: { id: 'e2', source: 'm_process', target: 'm_validate', type: 'CALLS' } },
      ],
    }

    globalThis.fetch = vi.fn((url) => {
      if (String(url).includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: classGraph }) })
    })

    renderGraph()
    await waitFor(() => expect(screen.getByLabelText('Selected conflict')).toBeInTheDocument())

    // Dropdown counts class members' distinct connections (without double-counting internal edges).
    const selector = screen.getByLabelText('Selected conflict')
    expect(selector).toHaveAttribute('title', expect.stringContaining('(2 connections)'))
    const conflictOptions = Array.from(selector.querySelectorAll('optgroup[label="Conflicts"] option'))
    expect(conflictOptions[0].textContent).toContain('OrderEngine')
    expect(conflictOptions[0].textContent).toContain('(2 connections)')
    expect(conflictOptions[0]).toHaveAttribute('title', conflictOptions[0].textContent)
    expect(conflictOptions[1].textContent).toContain('process_order')
    expect(conflictOptions[1].textContent).toContain('(2 connections)')
    expect(conflictOptions[1]).toHaveAttribute('title', conflictOptions[1].textContent)
    expect(conflictOptions[2].textContent).toContain('apply_discount')
    expect(conflictOptions[2].textContent).toContain('Signature changed')
    expect(conflictOptions[2].textContent).toContain('(1 connection)')

    // Select the class -> shows class header and method list only (no full-class diff).
    fireEvent.change(selector, { target: { value: 'cls_engine' } })
    const methodsRegion = screen.getByRole('region', { name: /Methods in OrderEngine/i })
    expect(within(methodsRegion).getByText('process_order')).toBeInTheDocument()
    expect(within(methodsRegion).getByText('apply_discount')).toBeInTheDocument()
    expect(within(methodsRegion).getByText('Signature changed')).toBeInTheDocument()
    expect(within(methodsRegion).getByText('L86')).toBeInTheDocument()
    expect(within(methodsRegion).getByText('validate')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: /Ours vs Theirs diff/i })).not.toBeInTheDocument()
    const panel = screen.getByRole('region', { name: /Function details/i })
    expect(within(panel).queryByText('class OrderEngine:')).not.toBeInTheDocument()
    expect(within(panel).getByText(/Select a method to inspect its Ours vs Theirs diff/i)).toBeInTheDocument()

    // Clicking a changed method centers the graph on it and shows its Ours/Theirs diff in the side panel.
    fireEvent.click(within(methodsRegion).getByRole('button', { name: /apply_discount/i }))
    const centerCol = screen.getByLabelText('Selected function')
    expect(within(centerCol).getByText('apply_discount')).toBeInTheDocument()
    expect(within(centerCol).getByText('L86')).toBeInTheDocument()
    expect(within(centerCol).getByText('Signature changed')).toBeInTheDocument()
    const callersCol = screen.getByLabelText('Callers')
    expect(within(callersCol).getByText('process_order')).toBeInTheDocument()
    const methodDiff = within(panel).getByRole('region', { name: /Ours vs Theirs diff/i })
    expect(within(methodDiff).getByText('def apply_discount(self, order): return 0')).toBeInTheDocument()
    expect(within(methodDiff).getByText('def apply_discount(self, order, ctx=None): return 1')).toBeInTheDocument()
  })

  it('replaces empty box with side-by-side Ours vs Theirs diff for a connected variable too', async () => {
    const varGraph = {
      nodes: [
        { data: { id: 'file__a_js', label: 'a.js', kind: 'file', status: 'file' } },
        {
          data: {
            id: 'var_cfg',
            label: 'Variable: API_URL (L4)',
            kind: 'Variable',
            status: 'collision',
            parent: 'file__a_js',
            line: 4,
            our_code: 'const API_URL = "https://a.example"',
            their_code: 'const API_URL = "https://b.example"',
          },
        },
        {
          data: {
            id: 'fn_use',
            label: 'Function: fetchData (L10)',
            kind: 'Function',
            status: 'unchanged',
            parent: 'file__a_js',
            line: 10,
          },
        },
      ],
      edges: [{ data: { id: 'e1', source: 'fn_use', target: 'var_cfg', type: 'CALLS' } }],
    }
    globalThis.fetch = vi.fn((url) => {
      if (String(url).includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: varGraph }) })
    })

    renderGraph()
    await waitFor(() => expect(screen.getByRole('region', { name: /Ours vs Theirs diff/i })).toBeInTheDocument())
    const diffRegion = screen.getByRole('region', { name: /Ours vs Theirs diff/i })
    expect(within(diffRegion).getByText('const API_URL = "https://a.example"')).toBeInTheDocument()
    expect(within(diffRegion).getByText('const API_URL = "https://b.example"')).toBeInTheDocument()
  })

  it('counts nested members, external edges, self-loops, and isolates classes by file in dropdown', async () => {
    const scopedGraph = {
      nodes: [
        { data: { id: 'file__a_py', label: 'a.py', kind: 'file', status: 'file' } },
        { data: { id: 'file__b_py', label: 'b.py', kind: 'file', status: 'file' } },
        {
          data: {
            id: 'cls_a',
            label: 'Class: Service (L1)',
            kind: 'Class',
            status: 'collision',
            parent: 'file__a_py',
            line: 1,
            end_line: 40,
            scope: '',
          },
        },
        {
          data: {
            id: 'cls_b',
            label: 'Class: Service (L1)',
            kind: 'Class',
            status: 'collision',
            parent: 'file__b_py',
            line: 1,
            end_line: 20,
            scope: '',
          },
        },
        {
          data: {
            id: 'm_a1',
            label: 'Method: run (L5)',
            kind: 'Method',
            status: 'unchanged',
            parent: 'file__a_py',
            line: 5,
            scope: 'Service',
          },
        },
        {
          data: {
            id: 'm_a_inner',
            label: 'Method: helper (L15)',
            kind: 'Method',
            status: 'unchanged',
            parent: 'file__a_py',
            line: 15,
            scope: 'Service.Inner',
          },
        },
        {
          data: {
            id: 'fn_ext',
            label: 'Function: ext (L50)',
            kind: 'Function',
            status: 'unchanged',
            parent: 'file__a_py',
            line: 50,
            scope: '',
          },
        },
      ],
      edges: [
        { data: { id: 'e_int', source: 'm_a1', target: 'm_a_inner', type: 'CALLS' } },
        { data: { id: 'e_ext', source: 'm_a1', target: 'fn_ext', type: 'CALLS' } },
        { data: { id: 'e_self', source: 'm_a_inner', target: 'm_a_inner', type: 'CALLS' } },
      ],
    }

    globalThis.fetch = vi.fn((url) => {
      if (String(url).includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: scopedGraph }) })
    })

    renderGraph()
    await waitFor(() => expect(screen.getByLabelText('Selected conflict')).toBeInTheDocument())

    const selector = screen.getByLabelText('Selected conflict')
    const conflictOptions = Array.from(selector.querySelectorAll('optgroup[label="Conflicts"] option'))
    expect(conflictOptions[0].textContent).toContain('Service — a.py (3 connections)')
    expect(conflictOptions[1].textContent).toContain('Service — b.py (0 connections)')

    // Class header displays real working-tree line range from end_line.
    fireEvent.change(selector, { target: { value: 'cls_a' } })
    expect(screen.getByText('L1–40')).toBeInTheDocument()
  })

  it('shows unchanged message in side panel for an unconnected unchanged method while keeping diff note for conflicts', async () => {
    const graphWithUnchangedMethod = {
      nodes: [
        { data: { id: 'file__orders_py', label: 'orders.py', kind: 'file', status: 'file' } },
        {
          data: {
            id: 'm_audit',
            label: 'Method: audit_hook (L312)',
            kind: 'Method',
            status: 'unchanged',
            parent: 'file__orders_py',
            line: 312,
            end_line: 331,
            scope: 'Engine',
          },
        },
        {
          data: {
            id: 'v_flag',
            label: 'Variable: ENABLE_AUDIT (L5)',
            kind: 'Variable',
            status: 'collision',
            parent: 'file__orders_py',
            line: 5,
            our_code: 'ENABLE_AUDIT = True',
            their_code: 'ENABLE_AUDIT = False',
          },
        },
      ],
      edges: [],
    }

    globalThis.fetch = vi.fn((url) => {
      if (String(url).includes('/api/analysis')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) })
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({ success: true, data: graphWithUnchangedMethod }),
      })
    })

    renderGraph()
    const selector = await screen.findByLabelText('Selected conflict')
    const panel = screen.getByRole('region', { name: /Function details/i })

    // Default conflict variable keeps the existing side panel message.
    expect(within(panel).getByText('Showing Ours vs Theirs diff in the main view.')).toBeInTheDocument()

    // Selecting the unconnected unchanged method shows the new message.
    fireEvent.change(selector, { target: { value: 'm_audit' } })
    expect(within(panel).getByText('Unchanged, so there is no diff to show.')).toBeInTheDocument()
    expect(within(panel).queryByText('Showing Ours vs Theirs diff in the main view.')).not.toBeInTheDocument()
  })
})
