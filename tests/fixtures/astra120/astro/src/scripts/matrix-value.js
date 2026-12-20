const value = 'ASTRA120_INITIAL';
const heading = document.querySelector('[data-testid="matrix-value"]');
if (heading) heading.textContent = value;

if (import.meta.hot) import.meta.hot.accept();
