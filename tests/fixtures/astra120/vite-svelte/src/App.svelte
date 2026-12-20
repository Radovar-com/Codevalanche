<script>
const isSecond = location.pathname === '/second';
function triggerError() { setTimeout(() => { throw new Error('ASTRA120_EXPECTED_RUNTIME_ERROR'); }, 0); }
</script>
<main><h1 data-testid="matrix-value">ASTRA120_INITIAL</h1>
  <button data-testid="matrix-inspect">Inspect this element</button>
  <a data-testid="matrix-navigation" href="/second">Open second route</a>
  <a data-testid="matrix-home" href="/">Home</a>
  {#if isSecond}<p data-testid="matrix-route">Second route</p>{/if}
  <button data-testid="matrix-error" onclick={triggerError}>Trigger runtime error</button>
</main>
