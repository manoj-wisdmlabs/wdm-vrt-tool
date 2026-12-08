'use strict';

const { ValidationError } = require('../lib/errors');

/** Parse `req[source]` with a zod schema; results land on `req.valid[source]`. */
function parse(schema, data, source) {
  const result = schema.safeParse(data);
  if (!result.success) {
    throw new ValidationError(
      `Invalid request ${source}`,
      result.error.issues.map((i) => ({ path: [source, ...i.path].join('.'), message: i.message })),
    );
  }
  return result.data;
}

function validate(schemas) {
  return (req, _res, next) => {
    req.valid = req.valid || {};
    for (const source of ['params', 'query', 'body']) {
      if (!schemas[source]) continue;
      const schema = typeof schemas[source] === 'function' ? schemas[source](req) : schemas[source];
      req.valid[source] = parse(schema, req[source] ?? {}, source);
    }
    next();
  };
}

module.exports = { validate };
