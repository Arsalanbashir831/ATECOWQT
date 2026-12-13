const entities = require('./entities');
module.exports = { ...entities, report: require('./reportService'), numbering: require('./numbering'), media: require('./media'), audit: require('./audit') };
