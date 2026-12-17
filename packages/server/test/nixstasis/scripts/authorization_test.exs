defmodule Nixstasis.Scripts.AuthorizationTest do
  use ExUnit.Case, async: true

  alias Nixstasis.Scripts.Authorization

  test "scope and targets use the same UUID representation without dropping invalid targets" do
    id = "abcd1234-5678-4901-abcd-123456789abc"
    session = %{"device_permissions" => %{"device_ids" => [String.upcase(id)]}}

    assert {:ok, [^id]} = Authorization.authorized_target_ids(session, [id, %{id: String.upcase(id)}])
    assert {:error, :unauthorized} = Authorization.authorized_target_ids(session, [id, Ecto.UUID.generate()])

    for invalid <- [nil, %{}, 1, "not-a-uuid", "1234567890123456"] do
      assert {:error, :unauthorized} = Authorization.authorized_target_ids(%{}, [id, invalid])
    end
  end

  test "manage access gates script authoring actions" do
    assert Authorization.can_create?(%{"script_permissions" => %{"can_manage" => true}})
    assert Authorization.can_validate?(%{"script_permissions" => %{"can_manage" => true}})
    refute Authorization.can_edit?(%{"script_permissions" => %{"can_manage" => false}})
  end

  test "view access is separate from manage access" do
    assert Authorization.can_view?(%{"script_permissions" => %{"can_view" => true}})
    refute Authorization.can_manage?(%{"script_permissions" => %{"can_view" => true}})
  end
end
