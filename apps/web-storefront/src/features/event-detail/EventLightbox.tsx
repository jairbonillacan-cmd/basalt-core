import { Lightbox } from "@eventos/ui";

interface EventLightboxProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly src: string;
  readonly alt: string;
  readonly caption: string;
  readonly originEl: HTMLElement | null;
}

export default function EventLightbox({
  open,
  onClose,
  src,
  alt,
  caption,
  originEl,
}: EventLightboxProps) {
  return (
    <Lightbox
      open={open}
      onClose={onClose}
      src={src}
      alt={alt}
      caption={caption}
      originEl={originEl}
    />
  );
}
