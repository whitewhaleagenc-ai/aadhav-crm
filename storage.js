// Where call recordings are kept.
// Default: the server's own disk (UPLOAD_DIR).
// Optional: any S3-compatible storage – Cloudflare R2, Backblaze B2, AWS S3, Wasabi…
// Turn it on by setting S3_BUCKET, S3_ENDPOINT, S3_ACCESS_KEY and S3_SECRET_KEY (see README).
const fs = require("fs");
const path = require("path");

const UPLOADS = path.resolve(process.env.UPLOAD_DIR || path.join(__dirname, "uploads"));
fs.mkdirSync(UPLOADS, { recursive: true });

const S3_ON = !!(process.env.S3_BUCKET && process.env.S3_ENDPOINT && process.env.S3_ACCESS_KEY && process.env.S3_SECRET_KEY);
let s3 = null, S3Cmd = null, presign = null;
if (S3_ON) {
  S3Cmd = require("@aws-sdk/client-s3");
  presign = require("@aws-sdk/s3-request-presigner").getSignedUrl;
  s3 = new S3Cmd.S3Client({
    endpoint: process.env.S3_ENDPOINT,
    // Backblaze: region is the middle part of the endpoint, e.g. s3.us-west-004.backblazeb2.com → us-west-004
    region: process.env.S3_REGION || ((process.env.S3_ENDPOINT || "").match(/s3\.([a-z0-9-]+)\.backblazeb2\.com/) || [])[1] || "auto",
    forcePathStyle: process.env.S3_PATH_STYLE === "1",
    // plain uploads/downloads (no extra checksum framing) – works with Backblaze B2 and other S3-compatible storage
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: { accessKeyId: process.env.S3_ACCESS_KEY, secretAccessKey: process.env.S3_SECRET_KEY },
  });
}
const BUCKET = process.env.S3_BUCKET;
const label = () => {
  if (!S3_ON) return "Server disk";
  const e = process.env.S3_ENDPOINT || "";
  return /r2\.cloudflarestorage\.com/.test(e) ? "Cloudflare R2" : /backblazeb2\.com/.test(e) ? "Backblaze B2" : /amazonaws\.com/.test(e) ? "Amazon S3" : "Cloud storage (S3)";
};

// Stored names: "<co>/<file>" on disk, "s3:<co>/<file>" in the cloud.
const isCloud = name => String(name || "").startsWith("s3:");
const diskPath = name => { const p = path.resolve(UPLOADS, String(name)); return p.startsWith(UPLOADS + path.sep) ? p : null; };

/** Keep a freshly uploaded file (already on disk). Returns the name to store in the database. */
async function keep(localFile, co, mime) {
  const rel = path.join(co, path.basename(localFile)).split(path.sep).join("/");
  if (!S3_ON) return rel;
  await s3.send(new S3Cmd.PutObjectCommand({ Bucket: BUCKET, Key: rel, Body: fs.createReadStream(localFile), ContentType: mime || "audio/mp4", ContentLength: fs.statSync(localFile).size }));
  fs.rm(localFile, () => {});
  return "s3:" + rel;
}

/** Send a recording to the browser: a short-lived link for cloud files, the file itself for disk files. */
async function send(res, name, mime, downloadAs) {
  if (isCloud(name)) {
    if (!S3_ON) return res.sendStatus(404);
    const q = { Bucket: BUCKET, Key: name.slice(3), ResponseContentType: mime || "audio/mp4" };
    if (downloadAs) q.ResponseContentDisposition = `attachment; filename="${downloadAs}"`;
    const url = await presign(s3, new S3Cmd.GetObjectCommand(q), { expiresIn: 600 });
    res.set("Cache-Control", "no-store");
    return res.redirect(302, url);
  }
  const file = diskPath(name);
  if (!file || !fs.existsSync(file)) return res.sendStatus(404);
  res.type(mime || "audio/mp4");
  if (downloadAs) return res.download(file, downloadAs);
  res.sendFile(file);
}

/** Delete a stored recording (disk or cloud). Never throws. */
async function remove(name) {
  try {
    if (isCloud(name)) { if (S3_ON) await s3.send(new S3Cmd.DeleteObjectCommand({ Bucket: BUCKET, Key: name.slice(3) })); return; }
    const file = diskPath(name); if (file) await fs.promises.rm(file, { force: true });
  } catch (e) { console.error("Could not delete recording", name, e.message); }
}

/** Move one disk recording to the cloud. Returns the new name. */
async function moveToCloud(name, mime) {
  if (!S3_ON || isCloud(name)) return name;
  const file = diskPath(name); if (!file || !fs.existsSync(file)) return null;
  await s3.send(new S3Cmd.PutObjectCommand({ Bucket: BUCKET, Key: name, Body: fs.createReadStream(file), ContentType: mime || "audio/mp4", ContentLength: fs.statSync(file).size }));
  await fs.promises.rm(file, { force: true });
  return "s3:" + name;
}

module.exports = { UPLOADS, S3_ON, label, keep, send, remove, moveToCloud, isCloud };
