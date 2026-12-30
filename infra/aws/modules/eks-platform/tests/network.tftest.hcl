# Native Terraform unit tests (Terraform 1.7+ mock providers, zero AWS cost).

mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-east-2a", "us-east-2b", "us-east-2c"]
    }
  }
}

mock_provider "aws" {
  alias = "us_east_1"
}

run "default_routes_are_standalone" {
  command = apply

  # Network only: the mocked ACM attributes cannot satisfy the rest.
  plan_options {
    target = [
      aws_route.public_default,
      aws_route.private_default,
    ]
  }

  variables {
    parent_domain = "example.com"
  }

  assert {
    condition = (
      aws_route.public_default.route_table_id == aws_route_table.public.id &&
      aws_route.public_default.destination_cidr_block == "0.0.0.0/0" &&
      aws_route.public_default.gateway_id == aws_internet_gateway.this.id
    )
    error_message = "The public route table must default to the internet gateway."
  }

  assert {
    condition = length(aws_route.private_default) == 2 && alltrue([
      for az, route in aws_route.private_default :
      route.route_table_id == aws_route_table.private[az].id &&
      route.destination_cidr_block == "0.0.0.0/0" &&
      route.nat_gateway_id == aws_nat_gateway.this[az].id
    ])
    error_message = "Each private route table must default to the NAT gateway in its own AZ."
  }

  assert {
    condition = alltrue([
      for table in concat([aws_route_table.public], values(aws_route_table.private)) :
      length(table.route) == 0
    ])
    error_message = "Route tables must not manage inline routes: they would remove the ones GuardDuty adds."
  }
}
