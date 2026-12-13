const mongoose = require('mongoose');
const certificateModel = mongoose.Schema({
    createdAt: {
        type: Date,
        default: Date.now,
        get: function (date) {
            return date.toLocaleDateString('en-US');
        }
    },
    count: Number,
    certificateNo: String,
    certificateTitle: {
        type: String,
        default: "Welder / Welder operator performance Qualification Record"
    },
    tempCertificateNo: String,
    iqamaPic: String,
    profilePic: String,
    qrLink: String,
    clientName: String,
    supervisorName: String,
    welderName: String,
    welderNameLabel: {
        type: String,
        default: "Welder's/Welder Operator's Name"
    },
    welderInspector: String,
    identification_wps: String,
    iqamaNo: String,
    qualifcationStandard: String,
    welderId: String,
    welderIdLabel: {
        type: String,
        default: "Welder Id No"
    },
    baseMetalSpecs: String,
    wtaRef: String,
    jointType: String,
    date_of_test: String,
    testCouponSize: String,
    fillerMetalElectrodeClass: String,
    weldType: String,
    weldDate: String,
    year: String,

    welderProcessActual: String,
    welderProcessRange: String,

    typesOfWeldersActual: String,
    typesOfWeldersRange: String,

    brackingActual: String,
    brackingRange: String,

    typesOfWieldActual: String,
    typesOfWieldRange: String,

    productTypeActual: String,
    productTypeRange: String,

    diameterOfPipeActual: String,
    diameterOfPipeRange: String,

    baseMetalp_pActual: String,
    baseMetalp_pRange: String,

    fillerMetalActual: String,
    fillerMetalRange: String,

    fillerMetalFNoActual: String,
    fillerMetalFNoRange: String,

    fillerMetalAdditionActual: String,
    fillerMetalAdditionRange: String,

    consumableInsertActual: String,
    consumableInsertRange: String,

    depositeThicknessActual: String,
    depositeThicknessRange: String,

    welderPositionActual: String,
    welderPositionRange: String,

    verticalProgressionActual: String,
    verticalProgressionRange: String,
    typesOfFuelGasActual: String,
    typesOfFuelGasRange: String,

    insertGasBackingActual: String,
    insertGasBackingRange: String,

    transferModelActual: String,
    transferModelRange: String,

    currentTypePolarityActual: String,
    currentTypePolarityRange: String,

    virtualInspectorChecked: String,
    visualInspectionTestLabel: { type: String, default: "Visual Inspection" },
    virtualInspectorReportNo: String,
    virtualInspectorResults: String,

    radiographyChecked: String,
    ndtTestLabel: { type: String, default: "NDT" },
    radiographyReportNo: String,
    radiographyResults: String,

    mechTestChecked: String,
    mechanicalTestLabel: { type: String, default: "Mechanical Test" },
    mechTestReportNo: String,
    mechTestResults: String,

    attr1key: String,
    attr1value: String,
    attr1range: String,

    attr2key: String,
    attr2value: String,
    attr2range: String,

    attributes: [{
        key: String,
        value: String,
        range: String
    }],
    isDeleted: {
        type: Boolean,
        default: false
    }


})

certificateModel.plugin(require('./plugins/recordMeta'));
// Unique, but only for documents that actually have the number (legacy rows may not).
certificateModel.index({ certificateNo: 1 }, { unique: true, partialFilterExpression: { certificateNo: { $type: 'string' } } });

const Certificate = mongoose.model("Certificate", certificateModel);
module.exports = Certificate
