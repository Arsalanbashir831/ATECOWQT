var express = require("express");
const reports = require("../services/reportService");
const { requireRole } = require("../middleware/auth");
const { ctxOf } = require("./helpers");

var router = express.Router();

// Reports are the one module inspectors may use; nothing here is public.
router.use(requireRole("supervisor", "inspector"));

const home = (req) => (req.auth.role === "inspector" ? "/inspector" : "/supervisor");

router.get("/", (req, res) => {
  res.render("InsertReport");
});

// The insert form posts JSON: welder rows followed by one object with the report-level fields.
router.post("/insert", async (req, res) => {
  try {
    await reports.create(ctxOf(req), req.body);
    res.send(home(req)); // the page's script navigates to this URL
  } catch (error) {
    console.error("Report insert failed:", error.message);
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
});

router.post("/edit/:doc_id", async (req, res, next) => {
  try {
    res.status(200).render("EditReport", { record: await reports.get(req.params.doc_id) });
  } catch (err) {
    next(err);
  }
});

router.post("/update/:doc_id", async (req, res, next) => {
  try {
    await reports.updateFromForm(ctxOf(req), req.params.doc_id, req.body);
    res.redirect(home(req));
  } catch (err) {
    next(err);
  }
});

// Deleting a welder row archives it (it can be restored); the row is identified by its own _id.
router.post("/delete/:doc_id/row/:row_id", async (req, res, next) => {
  try {
    await reports.removeRow(ctxOf(req), req.params.doc_id, req.params.row_id);
    res.redirect(home(req));
  } catch (err) {
    next(err);
  }
});

router.post("/restore/:doc_id/row/:row_id", requireRole("supervisor"), async (req, res, next) => {
  try {
    await reports.restoreRow(ctxOf(req), req.params.doc_id, req.params.row_id);
    res.redirect(home(req));
  } catch (err) {
    next(err);
  }
});

router.post("/view/:doc_id", async (req, res, next) => {
  try {
    const record = await reports.get(req.params.doc_id);
    res.status(200).render("ViewReport", { record, doc_id: record.doc_id, session: req.session.user });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
