variable "api_key" {
  description = "Daytona v2 API key"
  type        = string
  sensitive   = true
}

variable "target" {
  description = "Optional Daytona region in which the built image is verified"
  type        = string
  default     = ""
}

variable "snapshot_name_prefix" {
  description = "Prefix for the immutable Daytona base image name"
  type        = string
}

variable "deploy_path" {
  description = "Path to packages/daytona-infra"
  type        = string
}

variable "source_hash" {
  description = "Hash of source files — triggers rebuild when changed"
  type        = string
}
