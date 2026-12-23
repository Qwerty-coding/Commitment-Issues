import './App.css'
import Navbar from './components/navbar'
import Dashboard from './tabs/dashboard'
import Resolve from './tabs/resolve'
import Commitgraph from './tabs/commitgraph'
import History from './tabs/history'
import Compare from './tabs/compare'
import ErrorBoundary from './components/ErrorBoundary'
import NotFound from './components/NotFound'

import { BrowserRouter, Routes, Route } from 'react-router-dom'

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
                <Route path="/suggestions" element={<Resolve initialView="workspace" />} />
                <Route path="/conflicts" element={<Resolve initialView="conflicts" />} />
                <Route path="/treediff" element={<Resolve initialView="treediff" />} />
                <Route
                  path="/context"
                  element={
                    <Resolve
                      initialView="workspace"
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
