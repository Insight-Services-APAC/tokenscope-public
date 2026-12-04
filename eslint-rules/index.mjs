// @ts-check
import boundedArrayBind from './bounded-array-bind.mjs'
import catchReturnsDefault from './catch-returns-default.mjs'

/** Local ESLint plugin: TokenScope's own code-quality rules. */
export default {
  meta: { name: 'tokenscope' },
  rules: {
    'bounded-array-bind': boundedArrayBind,
    'catch-returns-default': catchReturnsDefault,
  },
}
