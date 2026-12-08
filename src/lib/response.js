'use strict';

/** Uniform success envelope: { success: true, data, request_id }. */
function ok(res, data, status = 200) {
  return res.status(status).json({ success: true, data, request_id: res.req.id });
}

module.exports = { ok };
