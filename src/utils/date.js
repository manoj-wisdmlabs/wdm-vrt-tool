'use strict';

/** YYYY-MM-DD for `date` as seen in `timeZone`. */
function formatDate(date, timeZone) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

/** Shift a YYYY-MM-DD string by `days` (calendar arithmetic, timezone-free). */
function addDays(isoDate, days) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

module.exports = { formatDate, addDays, ISO_DATE };
