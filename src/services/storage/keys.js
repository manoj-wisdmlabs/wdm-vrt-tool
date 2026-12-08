'use strict';

/**
 * Single source of truth for where every image lives in storage.
 * Paths are deterministic so the service can find prior captures with no
 * local state:
 *
 *   {root}/{site}/before-after/{env}/before/{slug}
 *   {root}/{site}/before-after/{env}/after/{slug}
 *   {root}/{site}/before-after/{env}/diff/{slug}
 *   {root}/{site}/compare/{staging|live|diff}/{slug}
 *   {root}/{site}/daily/captures/{YYYY-MM-DD}/{slug}
 *   {root}/{site}/daily/diffs/{YYYY-MM-DD}/{slug}
 *   {root}/{site}/daily/reference/{slug}
 */
function createKeys(rootFolder) {
  const site = (siteId) => `${rootFolder}/${siteId}`;

  return {
    site,
    beforeAfter: {
      prefix: (siteId, env, phase) => `${site(siteId)}/before-after/${env}/${phase ? `${phase}/` : ''}`,
      asset: (siteId, env, phase, slug) => `${site(siteId)}/before-after/${env}/${phase}/${slug}`,
    },
    compare: {
      prefix: (siteId, kind) => `${site(siteId)}/compare/${kind ? `${kind}/` : ''}`,
      asset: (siteId, kind, slug) => `${site(siteId)}/compare/${kind}/${slug}`,
    },
    daily: {
      capturesPrefix: (siteId, date) => `${site(siteId)}/daily/captures/${date ? `${date}/` : ''}`,
      capture: (siteId, date, slug) => `${site(siteId)}/daily/captures/${date}/${slug}`,
      diffsPrefix: (siteId, date) => `${site(siteId)}/daily/diffs/${date ? `${date}/` : ''}`,
      diff: (siteId, date, slug) => `${site(siteId)}/daily/diffs/${date}/${slug}`,
      referencePrefix: (siteId) => `${site(siteId)}/daily/reference/`,
      reference: (siteId, slug) => `${site(siteId)}/daily/reference/${slug}`,
    },
    /** Last path segment of a public id. */
    slugOf: (publicId) => publicId.slice(publicId.lastIndexOf('/') + 1),
  };
}

module.exports = { createKeys };
