// Tiny shared status object, read by the optional health server.
export const status = {
  whatsapp: 'starting',
  since: new Date().toISOString(),
};

export function setWhatsAppState(state) {
  status.whatsapp = state;
  status.since = new Date().toISOString();
}
