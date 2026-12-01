import { getAuth } from "@clerk/express";
import multer from "multer";
import cloudinary from  "../config/cloudinary.js"; // your Cloudinary config file: change the path or name if it differs
import sql from "./db.js";

// Avatars are small, so this has its own 8 MB limit (your general upload keeps its 50 MB)
const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1 },
  fileFilter: (req, file, cb) =>
    /^image\/(jpeg|png|webp|heic|heif)$/i.test(file.mimetype)
      ? cb(null, true)
      : cb(new Error("NOT_IMAGE")),
});

const FOLDER = "ecodata/avatars";

// A small copy for lists: a square of the given size, in the best format for the phone
export const thumb = (url, size = 160) =>
  url && String(url).includes("/upload/")
    ? String(url).replace(
        "/upload/",
        `/upload/w_${size},h_${size},c_fill,g_face,f_auto,q_auto/`,
      )
    : url || null;

const uploadBuffer = (buffer, options) =>
  new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(options, (err, result) =>
      err ? reject(err) : resolve(result),
    );
    stream.end(buffer);
  });

const lastUpload = new Map();

export function registerMobileProfileRoutes(app) {
  // Upload or replace the signed-in user's photo
  app.post("/api/mobile/profile/photo", (req, res) => {
    const { userId } = getAuth(req);
    if (!userId)
      return res
        .status(401)
        .json({ success: false, message: "Please sign in to continue." });

    if (Date.now() - (lastUpload.get(userId) || 0) < 8000) {
      return res
        .status(429)
        .json({
          success: false,
          message: "Please wait a few seconds before uploading again.",
        });
    }

    avatarUpload.single("photo")(req, res, async (err) => {
      if (err) {
        const tooBig = err.code === "LIMIT_FILE_SIZE";
        return res.status(tooBig ? 413 : 400).json({
          success: false,
          message: tooBig
            ? "That photo is too large. Choose one under 8 MB."
            : "Choose a JPG, PNG or WebP photo.",
        });
      }
      if (!req.file)
        return res
          .status(400)
          .json({ success: false, message: "Choose a photo." });

      try {
        if (lastUpload.size > 5000) lastUpload.clear();
        lastUpload.set(userId, Date.now());

        const r = await uploadBuffer(req.file.buffer, {
          folder: FOLDER,
          public_id: userId, // the same id every time, so a new photo replaces the old one
          overwrite: true,
          invalidate: true,
          resource_type: "image",
          format: "jpg",
          allowed_formats: ["jpg", "jpeg", "png", "webp", "heic", "heif"],
          transformation: [
            { width: 512, height: 512, crop: "fill", gravity: "face" },
            { quality: "auto" },
          ],
        });

        const saved =
          await sql`UPDATE public.ecodata_users SET photo_url = ${r.secure_url}, updated_at = NOW() WHERE clerk_user_id = ${userId}
          RETURNING photo_url`;
          if(!saved.length){ 
            console.error("[EcoData mobile photo] no user row for", userId);
            return res.status(409).json({
              success: false,
              message: "Your account is still set up. Please try again in moment."
            });
          }
        
        return res.json({ success: true, photoUrl: r.secure_url });
      } catch (error) {
        console.error("[EcoData mobile profile photo]", error.message);
        return res
          .status(500)
          .json({
            success: false,
            message: "Could not upload the photo. Please try again.",
          });
      }
    });
  });


  // The saved photo. The app asks for this on start, so it never depends on another route sending it.
  app.get("/api/mobile/profile/photo", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId) return res.status(401).json({ success: false, message: "Please sign in to continue." });

      const [u] = await sql`SELECT photo_url FROM public.ecodata_users WHERE clerk_user_id = ${userId} LIMIT 1`;
      res.set("Cache-Control", "no-store");
      return res.json({ success: true, photoUrl: u?.photo_url || null });
    } catch (error) {
      console.error("[EcoData mobile profile photo read]", error.message);
      return res.status(500).json({ success: false, message: "Unable to load your photo right now." });
    }
  });

  // Remove it
  app.delete("/api/mobile/profile/photo", async (req, res) => {
    try {
      const { userId } = getAuth(req);
      if (!userId)
        return res
          .status(401)
          .json({ success: false, message: "Please sign in to continue." });

      await cloudinary.uploader
        .destroy(`${FOLDER}/${userId}`, { invalidate: true })
        .catch(() => {});
      await sql`UPDATE public.ecodata_users SET photo_url = NULL, updated_at = NOW() WHERE clerk_user_id = ${userId}`;
      return res.json({ success: true });
    } catch (error) {
      console.error("[EcoData mobile profile photo remove]", error.message);
      return res
        .status(500)
        .json({
          success: false,
          message: "Could not remove the photo. Please try again.",
        });
    }
  });
}
