defmodule NixstasisWeb.CommandPolicyLiveTest do
  use NixstasisWeb.ConnCase

  import Phoenix.LiveViewTest

  alias Nixstasis.Domain

  setup %{conn: conn} do
    conn =
      conn
      |> init_test_session(%{})
      |> put_session("command_policy_permissions", %{
        "can_view_status" => true,
        "can_view_details" => true,
        "can_manage" => true
      })
      |> put_session("device_permissions", %{"can_view" => true, "can_manage" => true})

    {:ok, network} = Domain.create_command_allowlist_category(%{slug: "network", display_name: "Network"})

    {:ok, entry} =
      Domain.create_command_allowlist_entry(%{name: "df", command_path: "/usr/bin/df", description: "Disk usage"})

    {:ok, _} = Domain.create_command_allowlist_entry_category(%{command_entry_id: entry.id, category_id: network.id})

    %{conn: conn, category: network, entry: entry}
  end

  test "invalid category rolls back entry changes and removals", %{entry: entry, category: category} do
    save = fn -> Domain.update_command_allowlist_entry(entry, %{description: "changed"}) end
    assert {:error, _} = Nixstasis.CommandAllowlists.save_entry(save, [Ecto.UUID.generate()])
    assert {:ok, saved} = Domain.get_command_allowlist_entry(entry.id)
    assert saved.description == entry.description
    assert [link] = Nixstasis.CommandAllowlists.entry_categories(entry.id)
    assert link.category_id == category.id
  end

  test "resend reloads the selected policy and refuses a stale view", %{conn: conn} do
    {:ok, device} = Nixstasis.Devices.register_device(%{mac_address: "AA:BB:CC:DD:12:36", product_name: "retry"})
    {:ok, device} = Nixstasis.Devices.approve_device(device)
    {:ok, first} = Nixstasis.CommandAllowlists.queue_revoke_all(device.id)
    [original] = Nixstasis.Devices.pop_pending_commands(device)
    {:ok, view, _} = live(conn, ~p"/scripts/command-policies")
    assert render_click(view, "retry_assignment", %{"id" => first.id}) =~ "Assignment resent"
    assert [retried] = Nixstasis.Devices.pop_pending_commands(device)
    assert retried.id != original.id
    assert retried.command_payload == original.command_payload

    {:ok, current} = Nixstasis.CommandAllowlists.queue_revoke_all(device.id)
    assert render_click(view, "retry_assignment", %{"id" => first.id}) =~ "Only the latest revision"
    assert [command] = Nixstasis.Devices.pop_pending_commands(device)
    assert command.command_payload["payload_ref"] == current.id
  end

  test "a rejected policy command leaves the previous revision queued" do
    {:ok, device} = Nixstasis.Devices.register_device(%{mac_address: "AA:BB:CC:DD:EE:F4", product_name: "device"})
    {:ok, device} = Nixstasis.Devices.approve_device(device)
    assert {:ok, previous} = Nixstasis.CommandAllowlists.queue_revoke_all(device.id)

    Nixstasis.Repo.query!(
      "ALTER TABLE pending_commands ADD CONSTRAINT reject_policy CHECK (status <> 'queued' OR command_payload->>'type' <> 'apply_command_policy') NOT VALID"
    )

    assert {:error, _} = Nixstasis.CommandAllowlists.queue_revoke_all(device.id)
    assert {:ok, [saved]} = Domain.list_command_policy_assignments()
    assert saved.id == previous.id
    assert [command] = Nixstasis.Devices.pop_pending_commands(device)
    assert command.command_payload["payload_ref"] == previous.id
  end

  test "lists command entries and supports category filter", %{conn: conn, category: category, entry: entry} do
    {:ok, _view, html} = live(conn, ~p"/scripts/command-policies")
    assert html =~ entry.name
    assert html =~ "Command Policies"

    {:ok, _view, filtered_html} = live(conn, ~p"/scripts/command-policies?category_id=#{category.id}")
    assert filtered_html =~ entry.name
  end

  test "deleting a category asks for confirmation first", %{conn: conn} do
    {:ok, temporary} = Domain.create_command_allowlist_category(%{slug: "temporary", display_name: "Temporary"})
    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")

    view |> element("button[phx-click='request_delete_category'][phx-value-id='#{temporary.id}']") |> render_click()
    assert has_element?(view, "#delete-category-modal", "Temporary")

    view |> element("#delete-category-modal-cancel") |> render_click()
    refute has_element?(view, "#delete-category-modal")
    assert {:ok, _} = Domain.get_command_allowlist_category(temporary.id)

    view |> element("button[phx-click='request_delete_category'][phx-value-id='#{temporary.id}']") |> render_click()
    html = view |> element("#delete-category-modal-confirm") |> render_click()

    assert html =~ "Category deleted"
    refute has_element?(view, "button[phx-value-id='#{temporary.id}']")
    assert {:error, _} = Domain.get_command_allowlist_category(temporary.id)
  end

  test "assignment pickers are labelled checkbox lists that count selections", %{
    conn: conn,
    category: category,
    entry: entry
  } do
    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")

    assert has_element?(view, "#assignment-entry_ids legend", "Command entries · 0 selected")

    view
    |> element("#assignment-form")
    |> render_change(%{"assignment" => %{"entry_ids" => ["", entry.id], "category_ids" => ["", category.id]}})

    assert has_element?(view, "#assignment-entry_ids legend", "1 selected")
    assert has_element?(view, "#assignment-entry_ids input[type='checkbox'][value='#{entry.id}'][checked]")
    assert has_element?(view, "#assignment-category_ids legend", "1 selected")
  end

  test "command entry actions form a labelled icon action bar", %{conn: conn, entry: entry} do
    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")

    assert has_element?(view, "#command-entries [role='group'][aria-label='Actions for #{entry.name}']")

    for label <- ["Copy path", "Assign", "Edit", "Duplicate", "Disable"] do
      assert has_element?(view, "#command-entries [aria-label='#{label} #{entry.name}'][data-tip='#{label}']")
    end
  end

  test "edit dialogs open for an existing entry and category", %{conn: conn, category: category, entry: entry} do
    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies/#{entry.id}/edit")
    assert has_element?(view, "#command-entry-form input[value='#{entry.command_path}']")

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies/categories/#{category.id}/edit")
    assert has_element?(view, "input[value='#{category.display_name}']")
  end

  test "editing an entry removes every unselected category", %{conn: conn, category: network, entry: entry} do
    {:ok, storage} = Domain.create_command_allowlist_category(%{slug: "storage", display_name: "Storage"})
    {:ok, _} = Domain.create_command_allowlist_entry_category(%{command_entry_id: entry.id, category_id: storage.id})

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies/#{entry.id}/edit")

    view
    |> element("#command-entry-form")
    |> render_submit(%{"form" => %{"name" => entry.name, "command_path" => entry.command_path, "category_ids" => []}})

    assert_patch(view)

    {:ok, joins} = Domain.list_command_allowlist_entry_categories()
    assert Enum.filter(joins, &(&1.command_entry_id == entry.id)) == []
    assert {:ok, _} = Domain.get_command_allowlist_category(network.id)
  end

  test "redirects without command policy detail permission", %{conn: conn} do
    conn =
      put_session(conn, "command_policy_permissions", %{
        "can_view_status" => true,
        "can_view_details" => false,
        "can_manage" => false
      })

    assert {:error, {:live_redirect, %{to: "/"}}} = live(conn, ~p"/scripts/command-policies")
  end

  test "assignment wizard only queues authorized approved devices", %{conn: conn, entry: entry} do
    {:ok, device} = Nixstasis.Devices.register_device(%{mac_address: "AA:BB:CC:AA:BB:01", product_name: "target"})
    {:ok, device} = Nixstasis.Devices.approve_device(device)

    {:ok, other_device} =
      Nixstasis.Devices.register_device(%{mac_address: "AA:BB:CC:AA:BB:02", product_name: "blocked"})

    {:ok, other_device} = Nixstasis.Devices.approve_device(other_device)

    conn =
      put_session(conn, "device_permissions", %{"can_view" => true, "can_manage" => true, "device_ids" => [device.id]})

    {:ok, view, html} = live(conn, ~p"/scripts/command-policies")
    assert html =~ "target"
    refute html =~ "blocked"

    view
    |> form("form[phx-submit='preview_assignment']",
      assignment: %{device_ids: [device.id], entry_ids: [entry.id], category_ids: []}
    )
    |> render_submit()

    # A manual-only preview lists the commands in a table, with no empty catalog table.
    assert has_element?(view, "#manual-preview td", entry.name)
    assert has_element?(view, "#manual-preview td code", entry.command_path)
    refute has_element?(view, "#catalog-preview")
    assert has_element?(view, "#assignment-preview details summary", "Raw policy payload")

    assert render(view) =~ "Confirm and queue"
    render_click(element(view, "button", "Confirm and queue"))

    assignments = Domain.list_command_policy_assignments() |> elem(1)
    assert Enum.any?(assignments, &(&1.device_id == device.id and &1.status == :queued))
    refute Enum.any?(assignments, &(&1.device_id == other_device.id))
  end

  test "assignment preview rejects invalid manual source IDs", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")

    render_submit(view, "preview_assignment", %{
      "assignment" => %{
        "device_ids" => [],
        "entry_ids" => ["not-a-uuid"],
        "category_ids" => [],
        "catalog_command_ids" => [],
        "catalog_category_ids" => []
      }
    })

    assert render(view) =~ "no longer available"
    refute Enum.any?(Domain.list_command_policy_assignments() |> elem(1))
  end

  test "assignment preview rejects stale catalog source IDs without queueing", %{conn: conn} do
    stale_command_id = Ecto.UUID.generate()
    stale_category_id = Ecto.UUID.generate()

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")

    render_submit(view, "preview_assignment", %{
      "assignment" => %{
        "device_ids" => [],
        "entry_ids" => [],
        "category_ids" => [],
        "catalog_command_ids" => [stale_command_id],
        "catalog_category_ids" => [stale_category_id]
      }
    })

    assert render(view) =~ "catalog commands or categories are no longer available"
    refute Enum.any?(Domain.list_command_policy_assignments() |> elem(1))
  end

  test "assignment preview rejects mixed malformed catalog source IDs", %{conn: conn} do
    %{command: command} = create_catalog_fixture()

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")

    render_submit(view, "preview_assignment", %{
      "assignment" => %{
        "device_ids" => [],
        "entry_ids" => [],
        "category_ids" => [],
        "catalog_command_ids" => [command.id, 123],
        "catalog_category_ids" => []
      }
    })

    assert render(view) =~ "catalog commands or categories are no longer available"
    refute Enum.any?(Domain.list_command_policy_assignments() |> elem(1))
  end

  test "assignment preview rejects scalar malformed catalog source IDs", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")

    render_submit(view, "preview_assignment", %{
      "assignment" => %{
        "device_ids" => [],
        "entry_ids" => [],
        "category_ids" => [],
        "catalog_command_ids" => 123,
        "catalog_category_ids" => []
      }
    })

    assert render(view) =~ "catalog commands or categories are no longer available"
    refute Enum.any?(Domain.list_command_policy_assignments() |> elem(1))
  end

  test "catalog search filters catalog command options", %{conn: conn} do
    create_catalog_fixture()

    {:ok, _command} =
      Domain.create_command_catalog_command(%{
        name: "uname",
        display_name: "Kernel name",
        description: "Kernel information",
        category_slugs: [],
        active: true
      })

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies?search=disk")

    assert has_element?(view, "#assignment-catalog_command_ids label", "df")
    refute has_element?(view, "#assignment-catalog_command_ids label", "uname")

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies?search=diagnostics")
    assert has_element?(view, "#assignment-catalog_command_ids label", "df")
    refute has_element?(view, "#assignment-catalog_command_ids label", "uname")
  end

  test "catalog preview shows per-device compatibility blockers", %{conn: conn} do
    %{command: command} = create_catalog_fixture()

    resolved = approved_device!("AA:BB:CC:AA:BC:01", "catalog-resolved")
    supported = approved_device!("AA:BB:CC:AA:BC:02", "catalog-partial")
    missing = approved_device!("AA:BB:CC:AA:BC:03", "catalog-missing")
    unsupported = approved_device!("AA:BB:CC:AA:BC:04", "catalog-unsupported")
    conflict = approved_device!("AA:BB:CC:AA:BC:05", "catalog-conflict")

    inventory!(resolved, package_installed: true, command_path: "/usr/bin/df")
    inventory!(supported, package_installed: :unknown, command_path: nil)
    inventory!(missing, package_installed: false, command_path: nil)
    inventory!(unsupported, os_release: %{"ID" => "alpine"}, package_installed: true, command_path: "/bin/df")
    inventory!(conflict, package_installed: true, command_path: "/custom/df")

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")
    assert has_element?(view, "#assignment-catalog_command_ids label", "df")

    view
    |> form("form[phx-submit='preview_assignment']",
      assignment: %{
        device_ids: [resolved.id, supported.id, missing.id, unsupported.id, conflict.id],
        entry_ids: [],
        category_ids: [],
        catalog_command_ids: [command.id],
        catalog_category_ids: []
      }
    )
    |> render_submit()

    html = render(view)
    assert html =~ "command path resolved"
    assert html =~ ">supported</span>"
    assert html =~ "missing package"
    assert html =~ "Install: apt install coreutils"
    assert html =~ "unsupported os"
    assert html =~ "conflict"
    assert html =~ "incompatible catalog commands detected"
    refute html =~ "Confirm and queue"
  end

  test "a valid path change requires confirmation of the updated preview", %{conn: conn, entry: entry} do
    device = approved_device!("AA:BB:CC:AA:BC:09", "changed-path")
    {:ok, view, _} = live(conn, ~p"/scripts/command-policies")

    view
    |> form("form[phx-submit='preview_assignment']", assignment: %{device_ids: [device.id], entry_ids: [entry.id]})
    |> render_submit()

    assert has_element?(view, "#manual-preview td code", "/usr/bin/df")
    {:ok, _} = Domain.update_command_allowlist_entry(entry, %{command_path: "/bin/df"})
    assert render_click(element(view, "button", "Confirm and queue")) =~ "Review the updated preview"
    assert has_element?(view, "#manual-preview td code", "/bin/df")
    assert {:ok, []} = Domain.list_command_policy_assignments()

    render_click(element(view, "button", "Confirm and queue"))
    assert {:ok, [assignment]} = Domain.list_command_policy_assignments()
    assert assignment.resolved_policy["commands"] == %{"df" => "/bin/df"}
  end

  test "removing a category link requires review even when a direct entry keeps the path", %{
    conn: conn,
    entry: entry,
    category: category
  } do
    device = approved_device!("AA:BB:CC:AA:BC:13", "changed-source")
    {:ok, view, _} = live(conn, ~p"/scripts/command-policies")

    view
    |> form("form[phx-submit='preview_assignment']",
      assignment: %{device_ids: [device.id], entry_ids: [entry.id], category_ids: [category.id]}
    )
    |> render_submit()

    [link] = Nixstasis.CommandAllowlists.entry_categories(entry.id)
    :ok = Domain.destroy_command_allowlist_entry_category(link)
    assert render_click(element(view, "button", "Confirm and queue")) =~ "Review the updated preview"
    assert has_element?(view, "#manual-preview td code", entry.command_path)
    assert {:ok, []} = Domain.list_command_policy_assignments()
  end

  test "losing the only target clears the preview until another device is selected", %{conn: conn, entry: entry} do
    device = approved_device!("AA:BB:CC:AA:BC:14", "original")
    replacement = approved_device!("AA:BB:CC:AA:BC:15", "replacement")
    {:ok, view, _} = live(conn, ~p"/scripts/command-policies")

    preview = fn target ->
      view
      |> form("form[phx-submit='preview_assignment']", assignment: %{device_ids: [target.id], entry_ids: [entry.id]})
      |> render_submit()
    end

    preview.(device)
    :ok = Nixstasis.Devices.delete_device(device)
    assert render_click(element(view, "button", "Confirm and queue")) =~ "Select at least one available approved device"
    refute has_element?(view, "button", "Confirm and queue")
    assert {:ok, []} = Domain.list_command_policy_assignments()

    preview.(replacement)
    render_click(element(view, "button", "Confirm and queue"))
    assert {:ok, [assignment]} = Domain.list_command_policy_assignments()
    assert assignment.device_id == replacement.id
  end

  test "losing a target refreshes the entire selection before queueing", %{conn: conn, entry: entry} do
    first = approved_device!("AA:BB:CC:AA:BC:10", "first")
    second = approved_device!("AA:BB:CC:AA:BC:11", "second")
    {:ok, view, _} = live(conn, ~p"/scripts/command-policies")

    view
    |> form("form[phx-submit='preview_assignment']",
      assignment: %{device_ids: [first.id, second.id], entry_ids: [entry.id]}
    )
    |> render_submit()

    :ok = Nixstasis.Devices.delete_device(second)
    assert render_click(element(view, "button", "Confirm and queue")) =~ "Review the updated preview"
    assert {:ok, []} = Domain.list_command_policy_assignments()
    render_click(element(view, "button", "Confirm and queue"))
    assert {:ok, [assignment]} = Domain.list_command_policy_assignments()
    assert assignment.device_id == first.id
  end

  test "a new catalog mapping needs confirmation even when the new path resolves", %{conn: conn} do
    %{command: command, mapping: mapping} = create_catalog_fixture()
    device = approved_device!("AA:BB:CC:AA:BC:12", "catalog-path")
    inventory!(device, package_installed: true, command_path: mapping.command_path)
    {:ok, view, _} = live(conn, ~p"/scripts/command-policies")

    view
    |> form("form[phx-submit='preview_assignment']",
      assignment: %{device_ids: [device.id], catalog_command_ids: [command.id]}
    )
    |> render_submit()

    assert has_element?(view, "#catalog-preview td code", "/usr/bin/df")
    {:ok, _} = Domain.update_command_catalog_mapping(mapping, %{command_path: "/bin/df"})
    inventory!(device, package_installed: true, command_path: "/bin/df")

    assert render_click(element(view, "button", "Confirm and queue")) =~ "Review the updated preview"
    assert has_element?(view, "#catalog-preview td code", "/bin/df")
    assert {:ok, []} = Domain.list_command_policy_assignments()

    render_click(element(view, "button", "Confirm and queue"))
    assert {:ok, [assignment]} = Domain.list_command_policy_assignments()
    assert assignment.resolved_policy["commands"] == %{"df" => "/bin/df"}
    assert assignment.source_snapshot["catalog_resolution"]["df"]["command_path"] == "/bin/df"
  end

  test "catalog confirmation rechecks current compatibility", %{conn: conn} do
    %{command: command} = create_catalog_fixture()
    device = approved_device!("AA:BB:CC:AA:BC:08", "catalog-rechecked")
    inventory!(device, package_installed: true, command_path: "/usr/bin/df")

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")

    view
    |> form("form[phx-submit='preview_assignment']",
      assignment: %{
        device_ids: [device.id],
        entry_ids: [],
        category_ids: [],
        catalog_command_ids: [command.id],
        catalog_category_ids: []
      }
    )
    |> render_submit()

    assert render(view) =~ "Confirm and queue"
    {:ok, _command} = Domain.update_command_catalog_command(command, %{active: false})

    assert render_click(element(view, "button", "Confirm and queue")) =~
             "catalog commands or categories are no longer available"

    refute has_element?(view, "#assignment-preview")
    assignments = Domain.list_command_policy_assignments() |> elem(1)
    refute Enum.any?(assignments, &(&1.device_id == device.id))
  end

  test "confirmation rechecks and pins direct manual and catalog versions even when paths stay the same", %{conn: conn} do
    %{command: catalog} = create_catalog_fixture()
    {:ok, manual} = Domain.create_command_allowlist_entry(%{name: "uname", command_path: "/usr/bin/uname"})
    device = approved_device!("AA:BB:CC:AA:BC:16", "versioned")
    inventory!(device, package_installed: true, command_path: "/usr/bin/df")
    {:ok, view, _} = live(conn, ~p"/scripts/command-policies")

    view
    |> form("form[phx-submit='preview_assignment']",
      assignment: %{device_ids: [device.id], entry_ids: [manual.id], catalog_command_ids: [catalog.id]}
    )
    |> render_submit()

    {:ok, _} = Domain.update_command_allowlist_entry(manual, %{current_version: 2})
    assert render_click(element(view, "button", "Confirm and queue")) =~ "Review the updated preview"
    {:ok, _} = Domain.update_command_catalog_command(catalog, %{current_version: 3})
    assert render_click(element(view, "button", "Confirm and queue")) =~ "Review the updated preview"
    assert {:ok, []} = Domain.list_command_policy_assignments()

    render_click(element(view, "button", "Confirm and queue"))
    assert {:ok, sources} = Domain.list_command_policy_assignment_sources()
    assert Map.new(sources, &{&1.source_id, &1.source_version}) == %{manual.id => 2, catalog.id => 3}
  end

  test "each device gets the manual entry and its own catalog path", %{conn: conn} do
    %{category: category, command: command} = create_catalog_fixture()
    {:ok, entry} = Domain.create_command_allowlist_entry(%{name: "uname", command_path: "/usr/bin/uname"})

    {:ok, _} =
      Domain.create_command_catalog_mapping(%{
        catalog_command_id: command.id,
        os_family: "fedora",
        package_manager: "dnf",
        package_name: "coreutils",
        command_path: "/bin/df"
      })

    device = approved_device!("AA:BB:CC:AA:BC:05", "catalog-queued")
    other = approved_device!("AA:BB:CC:AA:BC:06", "catalog-other")
    inventory!(device, package_installed: true, command_path: "/usr/bin/df")
    inventory!(other, os_release: %{"ID" => "fedora"}, package_installed: true, command_path: "/bin/df")

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies")

    view
    |> form("form[phx-submit='preview_assignment']",
      assignment: %{
        device_ids: [device.id, other.id],
        entry_ids: [entry.id],
        category_ids: [],
        catalog_command_ids: [],
        catalog_category_ids: [category.id]
      }
    )
    |> render_submit()

    assert render(view) =~ "Confirm and queue"
    render_click(element(view, "button", "Confirm and queue"))

    assignment =
      Domain.list_command_policy_assignments()
      |> elem(1)
      |> Enum.find(&(&1.device_id == device.id))

    assert assignment.resolved_policy["commands"] == %{"df" => "/usr/bin/df", "uname" => "/usr/bin/uname"}
    assert assignment.source_snapshot["entries"] == [entry.id]
    assert assignment.source_snapshot["catalog_categories"] == [category.id]
    assert assignment.source_snapshot["catalog_version"] == "catalog-v1"
    assert assignment.source_snapshot["catalog_resolution"]["df"]["command_path"] == "/usr/bin/df"

    sources = Domain.list_command_policy_assignment_sources() |> elem(1)
    catalog_source = Enum.find(sources, &(&1.assignment_id == assignment.id and &1.source_kind == "catalog_category"))
    refute Enum.any?(sources, &(&1.assignment_id == assignment.id and &1.source_kind == "catalog_command"))
    assert catalog_source.source_snapshot["catalog_version"] == "catalog-v1"
    assert catalog_source.source_snapshot["catalog_category_id"] == category.id
    assert catalog_source.source_snapshot["resolved_commands"]["df"]["package_name"] == "coreutils"

    [command] = Nixstasis.Devices.pop_pending_commands(device)
    assert command.command_payload["type"] == "apply_command_policy"
    assert command.command_payload["defer_payload"] == false
    payload = Jason.decode!(command.command_payload["payload"]["data"])
    assert payload["version"] == assignment.version
    assert payload["revision"] == assignment.revision
    assert payload["commands"] == assignment.resolved_policy["commands"]

    [other_command] = Nixstasis.Devices.pop_pending_commands(other)
    other_payload = Jason.decode!(other_command.command_payload["payload"]["data"])
    assert other_payload["commands"] == %{"df" => "/bin/df", "uname" => "/usr/bin/uname"}
  end

  test "periodic refresh keeps command entry modal open", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies/new")

    send(view.pid, :refresh_command_policies)

    html = render(view)
    assert html =~ "New Command Entry"
    assert html =~ ~s(autocomplete="off")
    assert html =~ ~s(autocorrect="off")
  end

  test "periodic refresh keeps category modal open", %{conn: conn} do
    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies/categories/new")

    send(view.pid, :refresh_command_policies)

    html = render(view)
    assert html =~ "New Category"
    assert html =~ ~s(autocorrect="off")
  end

  test "catalog preview is scoped to authorized devices", %{conn: conn} do
    %{command: command} = create_catalog_fixture()
    allowed = approved_device!("AA:BB:CC:AA:BC:06", "catalog-allowed")
    blocked = approved_device!("AA:BB:CC:AA:BC:07", "catalog-blocked")
    inventory!(allowed, package_installed: true, command_path: "/usr/bin/df")
    inventory!(blocked, package_installed: false, command_path: nil)

    conn =
      put_session(conn, "device_permissions", %{
        "can_view" => true,
        "can_manage" => true,
        "device_ids" => [allowed.id]
      })

    {:ok, view, html} = live(conn, ~p"/scripts/command-policies")
    assert html =~ "catalog-allowed"
    refute html =~ "catalog-blocked"

    render_submit(view, "preview_assignment", %{
      "assignment" => %{
        "device_ids" => [allowed.id, blocked.id],
        "entry_ids" => [],
        "category_ids" => [],
        "catalog_command_ids" => [command.id],
        "catalog_category_ids" => []
      }
    })

    html = render(view)
    assert html =~ allowed.id
    refute html =~ blocked.id
    refute html =~ "missing_package"
  end

  test "assignment actions are scoped to authorized devices", %{conn: conn} do
    {:ok, device} = Nixstasis.Devices.register_device(%{mac_address: "AA:BB:CC:AA:BB:03", product_name: "allowed"})
    {:ok, device} = Nixstasis.Devices.approve_device(device)

    {:ok, other_device} =
      Nixstasis.Devices.register_device(%{mac_address: "AA:BB:CC:AA:BB:04", product_name: "blocked"})

    {:ok, other_device} = Nixstasis.Devices.approve_device(other_device)

    {:ok, assignment} =
      Domain.create_command_policy_assignment(%{
        device_id: other_device.id,
        revision: 1,
        version: "policy-1",
        resolved_policy: %{"commands" => %{}}
      })

    conn =
      put_session(conn, "device_permissions", %{"can_view" => true, "can_manage" => true, "device_ids" => [device.id]})

    {:ok, view, html} = live(conn, ~p"/scripts/command-policies")

    refute html =~ other_device.id
    assert render_click(view, "retry_assignment", %{"id" => assignment.id}) =~ "Failed to resend assignment"
    assert render_click(view, "toggle_drift_warning", %{"id" => assignment.id}) =~ "Failed to update drift warning"
  end

  test "category form saves category", %{conn: conn} do
    Phoenix.PubSub.subscribe(Nixstasis.PubSub, "command_policy_audit")
    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies/categories/new")

    view
    |> form("#category-form", form: %{slug: "storage", display_name: "Storage", description: "Disk commands"})
    |> render_submit()

    categories = Domain.list_command_allowlist_categories() |> elem(1)
    assert Enum.any?(categories, &(&1.slug == "storage"))
    assert_receive {:command_policy_audit, %{action: :category_created, slug: "storage"}}
  end

  test "create form validates, saves, and emits audit event", %{conn: conn} do
    Phoenix.PubSub.subscribe(Nixstasis.PubSub, "command_policy_audit")

    {:ok, view, _html} = live(conn, ~p"/scripts/command-policies/new")

    invalid_html =
      view
      |> form("#command-entry-form", form: %{name: "Bad Name", command_path: "usr/bin/df", description: "bad"})
      |> render_submit()

    refute invalid_html =~ "Command entry saved"
    refute Enum.any?(Domain.list_command_allowlist_entries() |> elem(1), &(&1.name == "Bad Name"))

    view
    |> form("#command-entry-form",
      form: %{name: "uptime", command_path: "/usr/bin/uptime", description: "Show uptime", category_ids: []}
    )
    |> render_submit()

    entries = Domain.list_command_allowlist_entries() |> elem(1)
    assert Enum.any?(entries, &(&1.name == "uptime"))
    assert_receive {:command_policy_audit, %{action: :command_entry_created, name: "uptime"}}
  end

  defp create_catalog_fixture do
    {:ok, category} =
      Domain.create_command_catalog_category(%{
        slug: "diagnostics",
        display_name: "Diagnostics",
        description: "Diagnostic tools"
      })

    {:ok, command} =
      Domain.create_command_catalog_command(%{
        name: "df",
        display_name: "Disk free",
        description: "Disk usage",
        category_slugs: [category.slug],
        active: true
      })

    {:ok, mapping} =
      Domain.create_command_catalog_mapping(%{
        catalog_command_id: command.id,
        os_family: "debian",
        package_manager: "apt",
        package_name: "coreutils",
        command_path: "/usr/bin/df",
        install_hint: "apt install coreutils"
      })

    %{category: category, command: command, mapping: mapping}
  end

  defp approved_device!(mac_address, product_name) do
    {:ok, device} = Nixstasis.Devices.register_device(%{mac_address: mac_address, product_name: product_name})
    {:ok, device} = Nixstasis.Devices.approve_device(device)
    device
  end

  defp inventory!(device, opts) do
    attrs = %{
      device_id: device.id,
      observed_at: DateTime.utc_now() |> DateTime.truncate(:second),
      os_release: Keyword.get(opts, :os_release, %{"ID" => "debian"}),
      schema_version: 1,
      probe_catalog_version: "catalog-v1",
      architecture: "x86_64",
      package_manager: "apt",
      packages: package_evidence(Keyword.fetch!(opts, :package_installed)),
      commands: maybe_command_evidence(Keyword.get(opts, :command_path))
    }

    {:ok, snapshot} = Domain.create_device_command_inventory_snapshot(attrs)
    snapshot
  end

  defp package_evidence(:unknown), do: %{}
  defp package_evidence(installed?), do: %{"coreutils" => %{"installed" => installed?}}

  defp maybe_command_evidence(nil), do: %{}
  defp maybe_command_evidence(path), do: %{"df" => %{"path" => path}}
end
