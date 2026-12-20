import { Link } from '@remix-run/react';
export default function MatrixPage({ second = false }) {
  return <main><h1 data-testid="matrix-value">ASTRA120_INITIAL</h1>
    <button data-testid="matrix-inspect">Inspect this element</button>
    <Link data-testid="matrix-navigation" to="/second">Open second route</Link>
    <Link data-testid="matrix-home" to="/">Home</Link>
    {second && <p data-testid="matrix-route">Second route</p>}
    <button data-testid="matrix-error" onClick={() => setTimeout(() => { throw new Error('ASTRA120_EXPECTED_RUNTIME_ERROR'); }, 0)}>Trigger runtime error</button>
  </main>;
}
