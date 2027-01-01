defmodule Nixstasis.DeploymentTest do
  use ExUnit.Case, async: false

  alias Nixstasis.Deployment

  setup do
    original_base_domain = Application.get_env(:nixstasis, :base_domain)
    original_port = System.get_env("PORT")

    Application.put_env(:nixstasis, :base_domain, "devices.example.com")

    on_exit(fn ->
      if original_base_domain do
        Application.put_env(:nixstasis, :base_domain, original_base_domain)
      else
        Application.delete_env(:nixstasis, :base_domain)
      end

      if original_port do
        System.put_env("PORT", original_port)
      else
        System.delete_env("PORT")
      end
    end)

    :ok
  end

  test "port/0 defaults to the canonical internal port" do
    System.delete_env("PORT")

    assert Deployment.port() == 4000
  end

  test "port/0 accepts explicit overrides" do
    System.put_env("PORT", "4010")

    assert Deployment.port() == 4010
  end

  test "approved_tls_domain?/1 accepts reserved hosts and remote-access device hosts" do
    assert Deployment.approved_tls_domain?("auth.devices.example.com")
    assert Deployment.approved_tls_domain?("nixstasis.devices.example.com")

    assert Deployment.approved_tls_domain?(
             "atom-11111111222233334444555555555555-provisioning.devices.example.com",
             fn id -> id == "11111111-2222-3333-4444-555555555555" end
           )
  end

  test "approved_tls_domain?/1 rejects non-matching domains" do
    refute Deployment.approved_tls_domain?("unknown.devices.example.com")
    refute Deployment.approved_tls_domain?("atom-aabbccddeeff.other.example.com")
  end

  test "approved_tls_domain?/1 follows the configured host instead of the default name" do
    original = Application.get_env(:nixstasis, :deployment)

    on_exit(fn ->
      if original,
        do: Application.put_env(:nixstasis, :deployment, original),
        else: Application.delete_env(:nixstasis, :deployment)
    end)

    Application.put_env(:nixstasis, :deployment, phoenix_host: "fleet.devices.example.com")

    assert Deployment.approved_tls_domain?("Fleet.devices.example.com")
    assert Deployment.approved_tls_domain?("auth.devices.example.com")
    refute Deployment.approved_tls_domain?("nixstasis.devices.example.com")
  end

  test "validate_app_host!/2 accepts a direct subdomain of the base domain" do
    assert Deployment.validate_app_host!("fleet.acme.com", "acme.com") == "fleet.acme.com"
    assert Deployment.validate_app_host!("nixstasis.localhost", "localhost") == "nixstasis.localhost"

    longest_label = String.duplicate("a", 63) <> ".acme.com"
    assert Deployment.validate_app_host!(longest_label, "acme.com") == longest_label
  end

  test "validate_app_host!/2 rejects names that are too long for DNS" do
    label = String.duplicate("a", 63)
    base = Enum.map_join(1..3, ".", fn _ -> label end)

    # Together with the dot, the base takes 192 of the 253 characters.
    assert Deployment.validate_app_host!(String.duplicate("b", 61) <> "." <> base, base)

    for {host, base} <- [
          {String.duplicate("b", 62) <> "." <> base, base},
          {label <> "a.acme.com", "acme.com"},
          {"fleet." <> label <> "a.com", label <> "a.com"}
        ] do
      assert_raise ArgumentError, ~r/PHX_HOST/, fn -> Deployment.validate_app_host!(host, base) end
    end
  end

  test "validate_app_host!/2 rejects hosts that sign-in, certificates or routing cannot serve" do
    for host <- [
          "acme.com",
          "fleet.eu.acme.com",
          "fleet.other.com",
          "fleet.acme.com:8443",
          "*.acme.com",
          "Fleet.acme.com",
          "fleet.acme.com.",
          " fleet.acme.com",
          "fleet-.acme.com",
          "auth.acme.com",
          "frp-admin.acme.com",
          "atom-fleet.acme.com",
          "tls-validate-fleet.acme.com"
        ] do
      assert_raise ArgumentError, ~r/PHX_HOST/, fn -> Deployment.validate_app_host!(host, "acme.com") end
    end
  end

  test "subdomain_for/1 normalizes case and trailing dots" do
    assert {:ok, "auth"} = Deployment.subdomain_for("AUTH.DEVICES.EXAMPLE.COM.")
    assert {:ok, "atom-aabbccddeeff"} = Deployment.subdomain_for("atom-aabbccddeeff.devices.example.com.")
  end

  test "approved_tls_domain?/2 normalizes device hostnames before remote-access lookup" do
    assert Deployment.approved_tls_domain?(
             "ATOM-11111111222233334444555555555555.DEVICES.EXAMPLE.COM.",
             fn id -> id == "11111111-2222-3333-4444-555555555555" end
           )
  end

  test "subdomain_for/1 rejects bare base domains and nested subdomains" do
    assert :error = Deployment.subdomain_for("devices.example.com")
    assert :error = Deployment.subdomain_for("nested.auth.devices.example.com")
  end
end
