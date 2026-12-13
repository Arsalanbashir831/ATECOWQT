const mongoose = require('mongoose');

// One document per numbered collection. `seq` is the last number handed out.
const counterSchema = mongoose.Schema({
    _id: String,
    seq: { type: Number, required: true }
});

module.exports = mongoose.model('Counter', counterSchema);
