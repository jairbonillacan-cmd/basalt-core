/**
 * Metadatos mínimos de organizadores (<0.5 kB gzip, sin importar `org-data.ts` ni `catalog.ts`).
 * Usado por `routes/o/$slug.tsx` `head()` para mantener `__root__` ultraliviano.
 */

export interface OrgHeadMeta {
  readonly slug: string;
  readonly name: string;
  readonly bio: string;
}

const ORG_META_BY_SLUG: Readonly<Record<string, OrgHeadMeta>> = {
  "solaris-mx": {
    slug: "solaris-mx",
    name: "Solaris MX",
    bio: "Productora curada de sesiones de organic house y música electrónica al aire libre entre viñedos y arquitectura en Querétaro y Bajío.",
  },
  "distrito-vivo": {
    slug: "distrito-vivo",
    name: "Distrito Vivo",
    bio: "Festivales de gran formato y curaduría independiente en Ciudad de México con producción sonora de clase mundial y boletería directa.",
  },
  "boveda-puebla": {
    slug: "boveda-puebla",
    name: "Bóveda Puebla",
    bio: "Club industrial y colectivo de techno en San Andrés Cholula, Puebla. Sesiones all-night-long en formatos de aforo controlado.",
  },
  "roma-sound-system": {
    slug: "roma-sound-system",
    name: "Roma Sound System",
    bio: "Bar de escucha Hi-Fi y sesiones de vinilo en la colonia Roma Norte, Ciudad de México. House, jazz y selección analógica semanal.",
  },
  "comedia-norte": {
    slug: "comedia-norte",
    name: "Comedia Norte",
    bio: "Casa de stand-up y giras de comedia en vivo en Barrio Antiguo, Monterrey y el norte de México.",
  },
  "colonia-club": {
    slug: "colonia-club",
    name: "Colonia Club",
    bio: "Atardeceres de afro-house y terrazas arquitectónicas en la Colonia Americana de Guadalajara.",
  },
  "casa-agave": {
    slug: "casa-agave",
    name: "Casa Agave",
    bio: "Experiencias culturales, música acústica en patios coloniales y catas con maestros mezcaleros de Oaxaca.",
  },
  "selva-sonora": {
    slug: "selva-sonora",
    name: "Selva Sonora",
    bio: "Santuarios sonoros y sesiones sunrise en la Riviera Maya y Cancún con operación sostenible y acceso QR offline.",
  },
  "foro-creativo": {
    slug: "foro-creativo",
    name: "Foro Creativo",
    bio: "Encuentros de networking, industria musical y tecnología para promotores y creadores independientes en CDMX.",
  },
};

export function resolveOrgHeadMeta(slug: string): OrgHeadMeta | null {
  return ORG_META_BY_SLUG[slug.trim().toLowerCase()] ?? null;
}
