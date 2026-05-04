defmodule Cluster.Worker.Agent do
  use GenServer
  require Logger

  # ---------------------------------------------------------------------------
  # Public API
  # ---------------------------------------------------------------------------

  def start_link({agent_id, capabilities, handler_pid}) do
    name = Cluster.Worker.Registry.via(agent_id)

    case GenServer.start_link(__MODULE__, {agent_id, capabilities, handler_pid}, name: name) do
      {:error, {:already_started, pid}} -> {:ok, pid}
      other -> other
    end
  end

  def child_spec({agent_id, _capabilities, _handler_pid} = args) do
    %{
      id: {__MODULE__, agent_id},
      start: {__MODULE__, :start_link, [args]},
      restart: :temporary
    }
  end

  # ---------------------------------------------------------------------------
  # GenServer callbacks
  # ---------------------------------------------------------------------------

  @impl true
  def init({agent_id, capabilities, handler_pid}) do
    Logger.info("[Agent] #{agent_id} connected")

    {:ok,
     %{
       agent_id: agent_id,
       capabilities: capabilities,
       handler_pid: handler_pid,
       load: 0.0
     }}
  end

  @impl true
  def handle_info({:heartbeat, load, ts}, state) do
    Cluster.Scheduler.Watchdog.heartbeat(state.agent_id, load, ts, state.handler_pid)
    {:noreply, %{state | load: load}}
  end

  def handle_info({:accept, task_id}, state) do
    Cluster.Scheduler.Watchdog.accepted(state.agent_id, task_id)
    {:noreply, state}
  end

  def handle_info({:decline, task_id}, state) do
    Cluster.Scheduler.Watchdog.decline(task_id)
    {:noreply, state}
  end

  def handle_info({:complete, task_id, report}, state) do
    Cluster.Scheduler.Server.complete(task_id, report)
    {:noreply, state}
  end

  def handle_info({:error, task_id, reason}, state) do
    Cluster.Scheduler.Server.fail(task_id, reason)
    {:noreply, state}
  end
end
