// The two hooks this plugin uses from Payload's admin UI. The host has @payloadcms/ui; the plugin doesn't install it.
declare module '@payloadcms/ui' {
  export function useDocumentInfo(): { id?: number | string }
  export function useFormFields<T>(selector: (state: [Record<string, { value?: unknown } | undefined>, unknown]) => T): T
}
