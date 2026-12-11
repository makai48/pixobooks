import { supabase } from "./supabase";

const BUCKET = "shop-images";

/** Storage folders mirror entity types so images stay organized per domain. */
export type ImageFolder = "logos" | "items" | "avatars" | "customers" | "suppliers";

export async function uploadImage(
  file: File,
  folder: ImageFolder = "items"
): Promise<string> {
  const ext = file.name.split(".").pop()?.toLowerCase() || "png";
  const filename = `${folder}/${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}.${ext}`;

  const { error } = await supabase.storage
    .from(BUCKET)
    .upload(filename, file, {
      // Filenames are unique and never overwritten, so the object is
      // immutable: let every device keep it for a year instead of
      // re-downloading the same image every hour.
      cacheControl: "31536000",
      upsert: false,
      contentType: file.type,
    });
  if (error) throw error;

  const { data } = supabase.storage.from(BUCKET).getPublicUrl(filename);
  return data.publicUrl;
}

export async function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

/**
 * Smart handler: the file always lands in Storage and the row holds its public
 * URL. Small images used to be base64-inlined into the row, which meant every
 * list fetch re-downloaded the bytes for every item and customer — a catalog
 * of thumbnails dwarfed the rest of the payload. `fileToBase64` stays available
 * for callers that genuinely need an inline value.
 */
export async function processImageFile(
  file: File,
  folder: ImageFolder = "items"
): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("Please choose an image file");
  }
  if (file.size > 5 * 1024 * 1024) {
    throw new Error("Image must be under 5MB");
  }
  return uploadImage(file, folder);
}
