# Daytona credentials outlive the backend that used them: the deploy keeps
# binding a retained key to the control plane after sandbox_provider changes.

mock_provider "cloudflare" {}
mock_provider "external" {
  mock_data "external" {
    defaults = {
      result = {
        hash = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
      }
    }
  }
}
mock_provider "null" {}
mock_provider "random" {}
mock_provider "vercel" {}

variables {
  cloudflare_api_token        = "test-cloudflare-token"
  cloudflare_account_id       = "test-account"
  cloudflare_worker_subdomain = "test-account"
  deployment_name             = "daytona-backend-test"

  sandbox_provider   = "modal"
  modal_token_id     = "test-token"
  modal_token_secret = "test-secret"
  modal_workspace    = "test-workspace"
  modal_api_secret   = "test-api-secret"

  web_platform      = "cloudflare"
  project_root      = "../../../"
  enable_github_bot = false
  enable_slack_bot  = false
  enable_linear_bot = false
}

run "the_base_image_is_named_by_its_prefix_and_source_hash" {
  command = plan

  variables {
    sandbox_provider      = "daytona"
    daytona_api_key       = "test-daytona-key"
    daytona_base_snapshot = "openinspect-base"
  }

  assert {
    condition     = module.daytona_infra[0].snapshot_name == "openinspect-base-0123456789abcdef"
    error_message = "The Daytona base image must be named as the deploy names it (config.mjs sandboxArtifactName)."
  }
}

run "retained_daytona_credentials_build_nothing_after_a_provider_switch" {
  command = plan

  variables {
    daytona_api_key = "retained-key"
  }

  assert {
    condition     = length(module.daytona_infra) == 0
    error_message = "A non-Daytona backend must not build a Daytona base image."
  }
}

# The image build would send the key to Daytona Cloud, whatever the URL says.
run "rejects_a_daytona_url_from_an_earlier_release" {
  command = plan

  variables {
    daytona_api_key = "retained-key"
    daytona_api_url = "https://daytona.example.com/api"
  }

  expect_failures = [var.daytona_api_url]
}

run "ignores_a_leftover_daytona_url_without_a_key" {
  command = plan

  variables {
    daytona_api_url = "https://app.daytona.io/api"
  }

  assert {
    condition     = length(module.daytona_infra) == 0
    error_message = "A non-Daytona backend must not build a Daytona base image."
  }
}
