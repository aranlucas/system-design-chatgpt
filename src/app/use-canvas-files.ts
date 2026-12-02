import { z } from "zod/mini";
import { errorMessage } from "../shared/errors.ts";
import { useRef, type RefObject } from "react";
import { CaptureUpdateAction, MIME_TYPES, newElementWith } from "@excalidraw/excalidraw";
import type { DataURL, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import type {
  ExcalidrawElement,
  ExcalidrawImageElement,
  FileId,
} from "@excalidraw/excalidraw/element/types";

const imageMimeSchema = z.enum([
  MIME_TYPES.svg,
  MIME_TYPES.png,
  MIME_TYPES.jpg,
  MIME_TYPES.gif,
  MIME_TYPES.webp,
  MIME_TYPES.bmp,
  MIME_TYPES.ico,
  MIME_TYPES.avif,
  MIME_TYPES.jfif,
  MIME_TYPES.binary,
]);

export function useCanvasFiles(
  apiRef: RefObject<ExcalidrawImperativeAPI | null>,
  id: string,
  k: string,
  flash: (message: string) => void,
) {
  const uploadedFiles = useRef(new Set<string>()); // file ids the room already has
  const fetchingFiles = useRef(new Set<string>());

  // ---------- image files ----------
  // Elements only carry a fileId; the bytes go through R2 (/api/d/:id/files/:fileId).
  // As in excalidraw.com, the tab that has the bytes uploads them and then marks the element
  // "saved", which syncs like any edit and tells the other tabs the file is ready to fetch.
  const fileUrl = (fileId: string) =>
    `/api/d/${id}/files/${encodeURIComponent(fileId)}?k=${encodeURIComponent(k)}`;

  const setImageStatus = (fileId: string, status: "saved" | "error") => {
    const a = apiRef.current;

    if (!a) {
      return;
    }

    const els = a.getSceneElementsIncludingDeleted();

    const stale = (e: ExcalidrawElement): e is ExcalidrawImageElement =>
      e.type === "image" && e.fileId === fileId && e.status !== status;

    if (!els.some(stale)) {
      return;
    }

    a.updateScene({
      elements: els.map((e) => (stale(e) ? newElementWith(e, { status }) : e)),
      captureUpdate: CaptureUpdateAction.NEVER,
    });
  };

  const uploadFiles = () => {
    const a = apiRef.current;

    if (!a) {
      return;
    }

    const have = a.getFiles();

    for (const e of a.getSceneElementsIncludingDeleted()) {
      if (e.type !== "image" || e.isDeleted || !e.fileId) {
        continue;
      }

      const fileId = e.fileId;
      const file = have[fileId];

      if (!file || uploadedFiles.current.has(fileId)) {
        continue;
      }

      uploadedFiles.current.add(fileId);
      void (async () => {
        try {
          const source = await fetch(file.dataURL);

          if (!source.ok) {
            throw new Error("Could not read the image data");
          }

          const body = await source.blob();

          const res = await fetch(fileUrl(fileId), {
            method: "PUT",
            headers: { "Content-Type": file.mimeType },
            body,
          });

          if (res.ok) {
            return setImageStatus(fileId, "saved");
          }

          // The room refused the file (too large, not an image); retrying won't help.
          if (res.status === 413 || res.status === 415) {
            setImageStatus(fileId, "error");
            flash(
              res.status === 413
                ? "Image is too large to share (4 MB max)"
                : "Only images can be shared",
            );

            return;
          }

          uploadedFiles.current.delete(fileId);
        } catch {
          uploadedFiles.current.delete(fileId); // offline: the next flush retries
        }
      })().catch((failure) => flash(errorMessage(failure)));
    }
  };

  const fetchFiles = () => {
    const a = apiRef.current;

    if (!a) {
      return;
    }

    const have = a.getFiles();
    const missing = new Set<FileId>();

    for (const e of a.getSceneElementsIncludingDeleted()) {
      if (
        e.type === "image" &&
        !e.isDeleted &&
        e.fileId &&
        e.status === "saved" &&
        !have[e.fileId]
      ) {
        missing.add(e.fileId);
      }
    }

    for (const fileId of missing) {
      if (fetchingFiles.current.has(fileId)) {
        continue;
      }

      fetchingFiles.current.add(fileId);
      void (async () => {
        try {
          const res = await fetch(fileUrl(fileId));

          if (!res.ok) {
            throw new Error(`file ${fileId}: ${res.status}`);
          }

          const blob = await res.blob();

          const dataURL = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.addEventListener("load", () => {
              const result = z.string().safeParse(reader.result);

              if (result.success) {
                resolve(result.data);
              } else {
                reject(new Error("Expected a data URL from FileReader"));
              }
            });
            reader.addEventListener("error", () =>
              reject(reader.error ?? new Error("Failed to read file")),
            );
            reader.readAsDataURL(blob);
          });

          uploadedFiles.current.add(fileId);
          apiRef.current?.addFiles([
            {
              id: fileId,
              // SAFETY: FileReader.readAsDataURL above produced this string from the Blob; DataURL adds only Excalidraw's nominal representation brand.
              dataURL: dataURL as DataURL,
              mimeType: imageMimeSchema.parse(blob.type),
              created: Date.now(),
            },
          ]);
        } catch (e) {
          // eslint-disable-next-line no-console -- Operational failure reporting must remain visible to the host error logs.
          console.warn(e);
        } finally {
          // A failed fetch is retried on the next update from the room.
          fetchingFiles.current.delete(fileId);
        }
      })().catch((failure) => flash(errorMessage(failure)));
    }
  };

  return { uploadFiles, fetchFiles };
}
