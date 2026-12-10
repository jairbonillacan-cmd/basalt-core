import {
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
} from "react";
import { ImagePlus, Trash2, UploadCloud } from "lucide-react";
import { cn } from "../utils/cn";
import { triggerHaptic } from "../utils/haptics";

export interface FileDropzoneProps {
  label: string;
  description?: string | undefined;
  accept?: string;
  maxSizeMb?: number;
  variant?: "banner" | "avatar";
  file?: File | null | undefined;
  previewUrl?: string | undefined;
  onFileChange: (file: File | null) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * Carga de archivos nativa (<input type="file">) al estilo Stepbro Tasks.
 * Reemplaza los 381 KB de FilePond de shows.link por <2 KB con preview local y validación MIME/tamaño.
 */
export function FileDropzone({
  label,
  description = "PNG, JPG o WebP · Arrastra o haz clic para seleccionar",
  accept = "image/*",
  maxSizeMb = 10,
  variant = "banner",
  file,
  previewUrl,
  onFileChange,
  disabled = false,
  className,
}: FileDropzoneProps) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [objectUrl, setObjectUrl] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (!file || !file.type.startsWith("image/")) {
      setObjectUrl(undefined);
      return;
    }
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  const validateAndEmit = (candidate: File | null) => {
    if (!candidate) {
      setError(undefined);
      onFileChange(null);
      return;
    }
    const maxBytes = maxSizeMb * 1024 * 1024;
    if (candidate.size > maxBytes) {
      setError(`El archivo supera el máximo de ${maxSizeMb} MB.`);
      return;
    }
    if (accept === "image/*" && !candidate.type.startsWith("image/")) {
      setError("Solo se permiten archivos de imagen.");
      return;
    }
    setError(undefined);
    triggerHaptic(12);
    onFileChange(candidate);
  };

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    validateAndEmit(event.target.files?.[0] ?? null);
  };

  const handleDrop = (event: DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setDragging(false);
    if (disabled) return;
    validateAndEmit(event.dataTransfer.files?.[0] ?? null);
  };

  const activePreview = objectUrl ?? previewUrl;

  return (
    <div className={cn("min-w-0 space-y-2", className)}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[0.8125rem] font-medium text-[var(--ev-on-bg)]">{label}</span>
        <span className="ev-tabular text-xs text-[var(--ev-muted)]">Máx. {maxSizeMb} MB</span>
      </div>

      <label
        htmlFor={inputId}
        data-dragging={dragging ? "true" : "false"}
        onDragOver={(e) => {
          e.preventDefault();
          if (!disabled) setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={handleDrop}
        className={cn(
          "ev-dropzone relative flex w-full cursor-pointer items-center gap-4 overflow-hidden rounded-[var(--ev-radius-lg)] border border-dashed border-[var(--ev-outline-strong)] bg-[var(--ev-surface-low)] p-4 transition-colors duration-150",
          variant === "banner" ? "flex-col justify-center py-6 text-center" : "flex-row",
          disabled && "cursor-not-allowed opacity-50",
        )}
      >
        <input
          ref={inputRef}
          id={inputId}
          type="file"
          accept={accept}
          disabled={disabled}
          onChange={handleChange}
          className="ev-sr-only"
        />

        {activePreview ? (
          <img
            src={activePreview}
            alt={file?.name ?? label}
            className={cn(
              "shrink-0 border border-[var(--ev-outline-variant)] object-cover",
              variant === "avatar"
                ? "size-16 rounded-[var(--ev-radius-md)]"
                : "aspect-video w-full max-w-xs rounded-[var(--ev-radius-md)]",
            )}
          />
        ) : (
          <span
            aria-hidden="true"
            className="inline-flex size-12 shrink-0 items-center justify-center rounded-[var(--ev-radius-md)] border border-[var(--ev-outline-variant)] bg-[var(--ev-surface)] text-[var(--ev-on-bg)]"
          >
            {variant === "avatar" ? <ImagePlus className="size-5" /> : <UploadCloud className="size-5" />}
          </span>
        )}

        <div className="min-w-0 flex-1 space-y-0.5">
          <p className="m-0 truncate text-sm font-medium text-[var(--ev-on-bg)]">
            {file ? file.name : activePreview ? "Cambiar imagen" : "Seleccionar o arrastrar archivo"}
          </p>
          <p className="m-0 text-xs text-[var(--ev-muted)]">
            {file
              ? `${(file.size / 1024).toFixed(0)} KB · Listo para subir`
              : description}
          </p>
        </div>
      </label>

      {file || previewUrl ? (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => {
              if (inputRef.current) inputRef.current.value = "";
              validateAndEmit(null);
            }}
            className="ev-btn rounded-full bg-transparent px-3 py-1 text-xs text-[var(--ev-danger)]"
          >
            <Trash2 className="size-3.5" aria-hidden="true" />
            Quitar archivo
          </button>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="m-0 text-xs font-medium text-[var(--ev-danger)]">
          {error}
        </p>
      ) : null}
    </div>
  );
}
