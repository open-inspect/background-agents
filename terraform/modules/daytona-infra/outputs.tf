output "snapshot_build_id" {
  description = "ID of the base image build resource (for depends_on references)"
  value       = null_resource.daytona_snapshot.id
}

output "snapshot_name" {
  description = "Verified base image name; only switch traffic after the build succeeds"
  value       = local.snapshot_name
  depends_on  = [null_resource.daytona_snapshot]
}
