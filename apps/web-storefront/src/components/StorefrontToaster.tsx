import { Toaster, toast, type ToastInput } from "@eventos/ui";

export function notifyStorefront(input: ToastInput): number {
  return toast(input);
}

export default function StorefrontToaster() {
  return <Toaster label="Notificaciones de eventos.now" />;
}
