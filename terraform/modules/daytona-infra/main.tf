# Daytona Infrastructure Module
# Builds the base image used by Daytona sandboxes.
# Mirrors the pattern of terraform/modules/modal-app/ for Modal deployments.

locals {
  snapshot_name = "${var.snapshot_name_prefix}-${substr(var.source_hash, 0, 16)}"
}

resource "null_resource" "daytona_snapshot" {
  triggers = {
    source_hash   = var.source_hash
    snapshot_name = local.snapshot_name
    target        = var.target
    script_hash   = filesha256("${path.module}/scripts/build-snapshot.sh")
  }

  provisioner "local-exec" {
    command     = "${path.module}/scripts/build-snapshot.sh"
    interpreter = ["bash"]

    environment = {
      DAYTONA_API_KEY             = var.api_key
      DAYTONA_TARGET              = var.target
      DAYTONA_BASE_SNAPSHOT       = local.snapshot_name
      OPENINSPECT_IMAGE_CANDIDATE = local.snapshot_name
      DEPLOY_PATH                 = var.deploy_path
    }
  }
}
