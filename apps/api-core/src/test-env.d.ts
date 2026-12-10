declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {
    readonly ENVIRONMENT: Env["ENVIRONMENT"];
  }
}
