import React from 'react';
export default function App() {
  return <main><h1 data-testid="matrix-value">ASTRA120_INITIAL</h1>
    <button data-testid="matrix-inspect">Inspect this element</button>
    <a data-testid="matrix-navigation" href="/second">Open second route</a>
    <a data-testid="matrix-home" href="/">Home</a>
    {location.pathname === '/second' && <p data-testid="matrix-route">Second route</p>}
    <button data-testid="matrix-error" onClick={() => setTimeout(() => { throw new Error('ASTRA120_EXPECTED_RUNTIME_ERROR'); }, 0)}>Trigger runtime error</button>
  </main>;
}
