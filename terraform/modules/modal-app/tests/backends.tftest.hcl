mock_provider "null" {}
mock_provider "external" {}

variables {
  app_name           = "open-inspect"
  modal_token_id     = "test-token"
  modal_token_secret = "test-secret"
  workspace          = "test-workspace"
  deploy_path        = "."
  source_hash        = "test-source"
  fetch_app_info     = false
}

run "standard_omits_vm_image" {
  command = plan
  assert {
    condition     = null_resource.modal_deploy.triggers.build_vm_image == "false"
    error_message = "Standard deployments must not build the paid VM verification image."
  }
}
run "vm_image_change_forces_redeploy" {
  command = plan
  variables { build_vm_image = true }
  assert {
    condition     = null_resource.modal_deploy.triggers.build_vm_image == "true"
    error_message = "Selecting VM image provisioning must participate in deployment identity."
  }
}

run "short_endpoint_labels_are_unchanged" {
  command = plan
  variables { modal_environment_web_suffix = "lab-prod-eu" }
  assert {
    condition     = output.api_health_url == "https://test-workspace-lab-prod-eu--open-inspect-api-health.modal.run"
    error_message = "A host label under 63 characters must be used as is."
  }
}
# The expected hashes were computed outside Terraform with Python's hashlib:
#   label[:56] + "-" + hashlib.sha256(label.encode()).hexdigest()[:6]
run "label_of_exactly_63_characters_is_unchanged" {
  command = plan
  variables {
    workspace                    = "tidewater-robotics"
    modal_environment_web_suffix = "lab-prod-eu"
  }
  assert {
    condition     = output.api_create_sandbox_url == "https://tidewater-robotics-lab-prod-eu--open-inspect-api-create-sandbox.modal.run"
    error_message = "A host label of exactly 63 characters must be used as is."
  }
}
run "label_over_63_characters_is_shortened_like_modal" {
  command = plan
  variables {
    workspace                    = "tidewater-robotics"
    modal_environment_web_suffix = "lab-prod-eu1"
  }
  assert {
    condition     = output.api_create_sandbox_url == "https://tidewater-robotics-lab-prod-eu1--open-inspect-api-create-b69192.modal.run"
    error_message = "A host label over 63 characters must be shortened to 56 characters, a dash and 6 hash characters."
  }
  assert {
    condition     = output.api_health_url == "https://tidewater-robotics-lab-prod-eu1--open-inspect-api-health.modal.run"
    error_message = "A shorter function on the same workspace must keep its own host."
  }
}
run "health_label_over_63_characters_is_shortened_like_modal" {
  command = plan
  variables {
    workspace                    = "tidewater-robotics"
    modal_environment_web_suffix = "lab-prod-eu1-blue-01"
  }
  assert {
    condition     = output.api_health_url == "https://tidewater-robotics-lab-prod-eu1-blue-01--open-inspect-ap-c02c2b.modal.run"
    error_message = "The health endpoint host must be shortened when its label exceeds 63 characters."
  }
}
run "mixed_case_workspace_is_lowercased_before_hashing" {
  command = plan
  variables {
    workspace                    = "Tidewater-Robotics"
    modal_environment_web_suffix = "lab-prod-eu1"
  }
  assert {
    condition     = output.api_create_sandbox_url == "https://tidewater-robotics-lab-prod-eu1--open-inspect-api-create-b69192.modal.run"
    error_message = "Modal lowercases the workspace before it shortens and hashes the host label."
  }
}
