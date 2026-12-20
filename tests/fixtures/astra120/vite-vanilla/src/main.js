import { value } from "./value.js";

const heading = document.querySelector('[data-testid="matrix-value"]');
function render(nextValue) {
  heading.textContent = nextValue;
}
render(value);

document.querySelector('[data-testid="matrix-error"]').addEventListener("click", () => {
  setTimeout(() => { throw new Error("ASTRA120_EXPECTED_RUNTIME_ERROR"); }, 0);
});

if (import.meta.hot) {
  import.meta.hot.accept("./value.js", (updated) => {
    if (updated) render(updated.value);
  });
}
