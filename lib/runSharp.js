import sharp from "sharp";
import fs from "fs";
import path from "path";
import { isTiff, isStrayDirectoryError, cloneFirstImageOnly } from "./tiffRepair.js";

// The largest width or height each format can store. Bigger images are scaled
// down to fit rather than failing.
const MAX_SIDE = { webp: 16383, avif: 16384 };

// Very large, detailed photos can fail to encode as WebP even within its size
// limit (the encoder runs out of room for the image's layout data). When that
// happens, retry at 85% of the width until it fits. A 16,383px photo that fails
// typically works at ~14,000px.
const WEBP_RETRY_STEP = 0.85;
const WEBP_RETRY_ABOVE = 8000; // px; smaller images never hit this

async function compressImage(input, settings, output) {
  let source = input;
  let clone  = null;
  let scale  = 1;
  try {
    for (;;) {
      try {
        return await encode(source, input, settings, output, scale);
      } catch (err) {
        if (!clone && isTiff(input) && isStrayDirectoryError(err)) {
          // See tiffRepair.js: read from a clone without the TIFF's stray extra block.
          clone = source = cloneFirstImageOnly(input, path.dirname(output));
        } else if (/webpsave/.test(err.message) && err.outputWidth > WEBP_RETRY_ABOVE) {
          scale *= WEBP_RETRY_STEP;
        } else {
          throw err;
        }
      }
    }
  } finally {
    if (clone) fs.rmSync(clone, { force: true });
  }
}

// Reads `source` and writes `output`. `input` is the original file, which
// decides the output format when the preset keeps it. `scale` shrinks the
// final width further (used for WebP retries).
async function encode(source, input, settings, output, scale = 1) {
  const { keepOriginalDimensions, widthOverride, width, widthFactor, format, quality } = settings;

  // sharp refuses images over ~268 megapixels by default, as a guard against
  // untrusted uploads. These are the user's own files, and large print or
  // scan TIFFs easily go over that.
  const open = () => sharp(source, { limitInputPixels: false });

  // .rotate() turns photos upright using their EXIF orientation (phones often
  // store portrait shots sideways plus a "rotate" tag). Metadata, including that
  // tag, is stripped from the output, so without this they'd come out sideways.
  const pipeline = open().rotate();
  const meta     = await open().metadata();

  // When format is null, detect from input extension so we always apply
  // best-compression settings rather than sharp's defaults.
  const inputExt = path.extname(input).slice(1).toLowerCase();
  const resolvedFormat = format ?? ({ jpg: "jpeg", tif: "tiff" }[inputExt] ?? inputExt);

  // Orientations 5–8 are 90° turns: the upright width is the stored height.
  const turned        = (meta.orientation ?? 1) >= 5;
  const uprightWidth  = turned ? meta.height : meta.width;
  const uprightHeight = turned ? meta.width  : meta.height;

  let targetWidth = null;
  if (widthFactor != null) {
    targetWidth = Math.round(uprightWidth * widthFactor);
  } else if (!keepOriginalDimensions && width) {
    targetWidth = widthOverride ? width : Math.min(width, uprightWidth);
  }

  const maxSide = MAX_SIDE[resolvedFormat];
  if (maxSide) {
    const fitWidth = Math.floor(Math.min(maxSide, (maxSide * uprightWidth) / uprightHeight));
    if ((targetWidth ?? uprightWidth) > fitWidth) targetWidth = fitWidth;
  }

  if (scale < 1) targetWidth = Math.floor((targetWidth ?? uprightWidth) * scale);
  if (targetWidth != null) pipeline.resize({ width: targetWidth });

  switch (resolvedFormat) {
    // JPEG has no transparency: fill see-through areas with white, not black.
    case "jpeg":
      if (meta.hasAlpha) pipeline.flatten({ background: "#ffffff" });
      pipeline.jpeg({ quality, mozjpeg: true });
      break;
    case "webp":  pipeline.webp({ quality }); break;
    case "avif":  pipeline.avif({ quality }); break;
    // TIFFs stay lossless, like PNG. Deflate with a predictor is the smallest
    // lossless option Photoshop, Preview and Lightroom all open. 16-bit and
    // CMYK (print) TIFFs keep their depth, colours and profile exactly;
    // sharp would otherwise round-trip them through 8-bit sRGB.
    case "tiff": {
      const space =
        meta.space === "cmyk"   ? "cmyk" :
        meta.depth === "ushort" ? (meta.channels <= 2 ? "grey16" : "rgb16") : null;
      if (space) pipeline.pipelineColourspace(space).toColourspace(space);
      pipeline.keepIccProfile().tiff({ compression: "deflate", predictor: "horizontal" });
      break;
    }
    // Keep palette (8-bit) PNGs as palette PNGs; writing them as full colour
    // can make them much bigger than the original.
    default:      pipeline.png({ compressionLevel: 9, palette: Boolean(meta.isPalette) }); break;
  }

  try {
    await pipeline.toFile(output);
  } catch (err) {
    err.outputWidth = targetWidth ?? uprightWidth;
    throw err;
  }
}

export { compressImage };
