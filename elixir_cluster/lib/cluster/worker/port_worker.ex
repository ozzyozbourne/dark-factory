defmodule Cluster.Worker.PortWorker do
  use GenServer
  require Logger

  @kill_grace_ms 500

  # ---------------------------------------------------------------------------
  # Public API
  # ---------------------------------------------------------------------------

  def start_link({_task, _pi_path} = args) do
    # No registry name — nothing looks PortWorker up externally, and using a
    # name keyed on task_id breaks retry: when an attempt exits and the same
    # task_id is re-dispatched, the registry CRDT can still hold the (dead)
    # entry briefly, which makes the next start_link fail with :already_started.
    GenServer.start_link(__MODULE__, args)
  end

  def child_spec({task, _pi_path} = args) do
    task_id = task["id"]

    %{
      # Include a per-spawn unique integer so the supervisor doesn't reject
      # the second attempt on the same task_id.
      id: {__MODULE__, task_id, :erlang.unique_integer([:positive])},
      start: {__MODULE__, :start_link, [args]},
      restart: :temporary
    }
  end

  # ---------------------------------------------------------------------------
  # GenServer callbacks
  # ---------------------------------------------------------------------------

  @impl true
  def init({task, pi_path}) do
    Process.flag(:trap_exit, true)

    task_id = task["id"]
    work_dir = Path.join(System.tmp_dir!(), "pi-task-#{task_id}-#{:erlang.unique_integer([:positive])}")
    File.mkdir_p!(work_dir)

    port =
      Port.open(
        {:spawn_executable, pi_path},
        [
          :binary,
          :exit_status,
          {:line, 65_536},
          {:cd, work_dir},
          {:args, ["--mode", "rpc", "--no-session"]}
        ]
      )

    description = task["description"] || ""
    context = task["context"] || ""

    message =
      description <>
        if(context != "", do: "\n\nContext:\n#{context}", else: "") <>
        "\n\nWhen done, write a report to report.md summarising what you did."

    prompt_json =
      Jason.encode!(%{"id" => "r1", "type" => "prompt", "message" => message}) <> "\n"

    Port.command(port, prompt_json)

    state = %{
      task: task,
      task_id: task_id,
      port: port,
      work_dir: work_dir,
      buffer: ""
    }

    {:ok, state}
  end

  @impl true
  def handle_info({port, {:data, {:eol, line}}}, %{port: port} = state) do
    case Jason.decode(line) do
      {:ok, event} ->
        type = event["type"] || event["event"]
        if type == "agent_end" do
          Logger.debug("[PortWorker] #{state.task_id} agent_end received")
        end

      _ ->
        :ignore
    end

    {:noreply, state}
  end

  def handle_info({port, {:data, {:noeol, chunk}}}, %{port: port} = state) do
    # Partial line — accumulate in buffer
    {:noreply, %{state | buffer: state.buffer <> chunk}}
  end

  def handle_info({port, {:exit_status, 0}}, %{port: port} = state) do
    report_path = Path.join(state.work_dir, "report.md")

    report =
      if File.exists?(report_path) do
        File.read!(report_path)
      else
        Logger.warning("[PortWorker] #{state.task_id} exited 0 but no report.md found")
        ""
      end

    Cluster.Scheduler.Server.complete(state.task_id, report)
    cleanup(state.work_dir)
    {:stop, :normal, state}
  end

  def handle_info({port, {:exit_status, code}}, %{port: port} = state) do
    Logger.error("[PortWorker] #{state.task_id} exited with code #{code}")
    Cluster.Scheduler.Server.fail(state.task_id, "pi exited with code #{code}")
    cleanup(state.work_dir)
    {:stop, :normal, state}
  end

  def handle_info({:EXIT, port, reason}, %{port: port} = state) do
    Logger.error("[PortWorker] #{state.task_id} port crashed: #{inspect(reason)}")
    Cluster.Scheduler.Server.fail(state.task_id, "port crashed: #{inspect(reason)}")
    cleanup(state.work_dir)
    {:stop, :normal, state}
  end

  def handle_info(:kill_timeout, state) do
    case Port.info(state.port, :os_pid) do
      {:os_pid, os_pid} ->
        Logger.warning("[PortWorker] #{state.task_id} force killing OS pid #{os_pid}")
        System.cmd("kill", ["-9", to_string(os_pid)], stderr_to_stdout: true)

      nil ->
        :ok
    end

    Cluster.Scheduler.Server.fail(state.task_id, "task timed out")
    cleanup(state.work_dir)
    {:stop, :normal, state}
  end

  def handle_info(_msg, state), do: {:noreply, state}

  @impl true
  def terminate(_reason, state) do
    case Port.info(state.port, :os_pid) do
      {:os_pid, os_pid} ->
        System.cmd("kill", ["-15", to_string(os_pid)], stderr_to_stdout: true)
        Process.send_after(self(), :kill_timeout, @kill_grace_ms)

      nil ->
        :ok
    end

    catch_exit(fn -> Port.close(state.port) end)
    :ok
  end

  # ---------------------------------------------------------------------------
  # Private helpers
  # ---------------------------------------------------------------------------

  defp cleanup(work_dir) do
    File.rm_rf(work_dir)
  end

  defp catch_exit(fun) do
    try do
      fun.()
    catch
      _, _ -> :ok
    end
  end
end
