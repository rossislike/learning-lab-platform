# Adopts the default routes that were inline `route` blocks before
# modules/eks-platform moved to aws_route. The lookups find nothing on a fresh
# build, and importing a route already in state is a no-op. Delete this file (and
# the module's availability_zones output) once a Dev Deploy has applied it. After
# that, do not apply a commit from before the move: it deletes these routes.
locals {
  default_route_tables = merge(
    { public = "${local.name}-public" },
    { for az in module.platform.availability_zones : az => "${local.name}-private-${az}" },
  )

  # Tables that exist and have a default route. An ambiguous name is skipped, so
  # it can never import a route from the wrong VPC.
  default_route_import_ids = {
    for key, tables in data.aws_route_tables.default_route :
    key => "${tables.ids[0]}_0.0.0.0/0" if length(tables.ids) == 1
  }
}

data "aws_route_tables" "default_route" {
  for_each = local.default_route_tables

  filter {
    name   = "tag:Name"
    values = [each.value]
  }

  filter {
    name   = "route.destination-cidr-block"
    values = ["0.0.0.0/0"]
  }
}

import {
  for_each = { for key, id in local.default_route_import_ids : key => id if key == "public" }
  to       = module.platform.aws_route.public_default
  id       = each.value
}

import {
  for_each = { for key, id in local.default_route_import_ids : key => id if key != "public" }
  to       = module.platform.aws_route.private_default[each.key]
  id       = each.value
}
