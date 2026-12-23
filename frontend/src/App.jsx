import './App.css'
import Navbar from './components/navbar'
import Dashboard from './tabs/dashboard'
import Resolve from './tabs/resolve'
import Commitgraph from './tabs/commitgraph'
import History from './tabs/history'
import Compare from './tabs/compare'
import ErrorBoundary from './components/ErrorBoundary'
import NotFound from './components/NotFound'

import { BrowserRouter, Navigate, Routes, Route, useLocation } from 'react-router-dom'

function RedirectToResolve() {
  const { search } = useLocation()
  return <Navigate to={`/resolve${search}`} replace />
}

function App() {
  return (
    <BrowserRouter>
      <ErrorBoundary>
        <Navbar />

        <div className="app-layout">
          <main className="page-area" role="main">
            <ErrorBoundary>
              <Routes>
                <Route path="/" element={<Dashboard />} />
                <Route path="/resolve" element={<Resolve />} />
                <Route path="/suggestions" element={<Resolve />} />
                <Route path="/conflicts" element={<RedirectToResolve />} />
                <Route path="/treediff" element={<RedirectToResolve />} />
                <Route
                  path="/context"
                  element={
                    <Resolve
                      initialInspectorOpen={true}
                      initialInspectorTab="context"
                    />
                  }
                />
                <Route path="/commitgraph" element={<Commitgraph />} />
                <Route path="/graph" element={<Commitgraph />} />
                <Route path="/history" element={<History />} />
                <Route path="/compare" element={<Compare />} />
                <Route path="*" element={<NotFound />} />
              </Routes>
            </ErrorBoundary>
          </main>
        </div>
      </ErrorBoundary>
    </BrowserRouter>
  )
}

export default App
