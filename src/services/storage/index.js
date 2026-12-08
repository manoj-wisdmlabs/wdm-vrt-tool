'use strict';

const { CloudinaryStorage } = require('./cloudinary.storage');
const { MemoryStorage } = require('./memory.storage');

function createStorage({ config, logger }) {
  if (config.storage.driver === 'memory') {
    logger.warn('STORAGE_DRIVER=memory: screenshots are kept in RAM only (testing/dev use)');
    return new MemoryStorage();
  }
  return new CloudinaryStorage({ config, logger });
}

module.exports = { createStorage };
