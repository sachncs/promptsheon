// Local oxlint JS plugin: repository rules that oxlint has no built-in for.
// oxlint documents `jsPlugins` as alpha, so keep this file small and covered by
// `promptsheon.test.mjs`.

/** True when `node` asserts to `unknown` (`x as unknown` or `<unknown>x`). */
function isUnknownAssertion(node) {
  return (
    (node.type === 'TSAsExpression' || node.type === 'TSTypeAssertion') &&
    node.typeAnnotation.type === 'TSUnknownKeyword'
  );
}

/**
 * Bans `x as unknown as T`, `(x as unknown) as T` and `<T><unknown>x`.
 * A double assertion silences the type checker entirely; AGENTS.md asks for a
 * properly typed generic, a type guard or zod validation instead.
 */
const noDoubleAssertion = {
  meta: {
    type: 'problem',
    docs: { description: 'Disallow `as unknown as X` double assertions.' },
    messages: {
      doubleAssertion: 'Avoid `as unknown as X`: prefer a properly typed generic or a type guard.',
    },
    schema: [],
  },
  create(context) {
    function check(node) {
      let inner = node.expression;
      while (inner.type === 'ParenthesizedExpression') inner = inner.expression;
      if (isUnknownAssertion(inner)) context.report({ node, messageId: 'doubleAssertion' });
    }
    return { TSAsExpression: check, TSTypeAssertion: check };
  },
};

/** oxlint JS plugin exposing the repository's custom rules under the `promptsheon/` prefix. */
const plugin = {
  meta: { name: 'promptsheon' },
  rules: { 'no-double-assertion': noDoubleAssertion },
};

export default plugin;
