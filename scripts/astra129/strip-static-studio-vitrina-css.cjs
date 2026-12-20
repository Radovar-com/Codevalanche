// The preview attribute is set only by Vitrina. Keep OS-level reduced-motion
// rules and the shared selectors used by Studio.
module.exports = () => ({
  postcssPlugin: 'strip-static-studio-vitrina-css',
  Once(root) {
    root.walkRules(/\[data-cv-motion=/u, rule => {
      const selectors = rule.selectors.filter(selector => !/\[data-cv-motion=["']?reduced["']?\]/u.test(selector))
      if (selectors.length === 0) rule.remove()
      else rule.selectors = selectors
    })
  },
})
module.exports.postcss = true
