# =============================================================================
# F3-004 (Tier Rojo) — Residencia de Datos MX (AWS RDS mx-central-1 Querétaro)
# Terraform >= 1.9 | Providers: hashicorp/aws ~> 5.85, cloudflare/cloudflare ~> 5.0
# Cumple ADR-001, ADR-003, ADR-010 y LFPDPPP (residencia territorial 100% MX)
# =============================================================================

terraform {
  required_version = ">= 1.9.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.85"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "~> 5.0"
    }
  }

  # Estado remoto estrictamente en mx-central-1 (Querétaro) con cifrado SSE-KMS y locking.
  # Para Terraform >= 1.10 se puede habilitar adicionalmente `use_lockfile = true` sobre S3.
  backend "s3" {
    bucket         = "eventos-now-tfstate-mx-central-1"
    key            = "production/mx-residency/terraform.tfstate"
    region         = "mx-central-1"
    encrypt        = true
    dynamodb_table = "eventos-now-tfstate-locks-mx"
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project       = var.project_name
      Environment   = var.environment
      DataResidency = "MX"
      RegionPolicy  = "mx-central-1-only"
      Compliance    = "LFPDPPP"
      ManagedBy     = "terraform"
      Slice         = "F3-004"
    }
  }
}

# El proveedor Cloudflare lee CLOUDFLARE_API_TOKEN desde variables de entorno seguras (CI OIDC / Secrets Manager).
# Prohibido declarar tokens o api_key en archivos HCL.
provider "cloudflare" {}

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}
