declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {
    readonly DEFAULT_FANOUT_SHARDS: Env["DEFAULT_FANOUT_SHARDS"];
  }
}
