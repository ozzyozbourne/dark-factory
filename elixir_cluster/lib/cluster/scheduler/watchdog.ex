defmodule Cluster.Scheduler.Watchdog do
  use GenServer
  require Logger

  @tick_ms 3_000
  @evict_after_ms 10_000

  # ---------------------------------------------------------------------------
  # Public API
  # ---------------------------------------------------------------------------

  def start_link(_opts) do
    GenServer.start_link(__MODULE__, [], name: __MODULE__)
  end

  def agent_connected(agent_id, handler_pid, capabilities) do
    GenServer.cast(__MODULE__, {:agent_connected, agent_id, handler_pid, capabilities})
  end

  def agent_disconnected(agent_id) do
    GenServer.cast(__MODULE__, {:agent_disconnected, agent_id})
  end

  def heartbeat(agent_id, load, ts, handler_pid) do
    GenServer.cast(__MODULE__, {:heartbeat, agent_id, load, ts, handler_pid})
  end

  def accepted(agent_id, task_id) do
    GenServer.cast(__MODULE__, {:accepted, agent_id, task_id})
  end

  def decline(task_id) do
    GenServer.cast(__MODULE__, {:decline, task_id})
  end

  # Called by Scheduler when tasks move into the ready queue.
  def tasks_available(tasks) do
    GenServer.cast(__MODULE__, {:tasks_available, tasks})
  end

  # ---------------------------------------------------------------------------
  # GenServer callbacks
  # ---------------------------------------------------------------------------

  @impl true
  def init(_) do
    Process.send_after(self(), :tick, @tick_ms)

    {:ok,
     %{
       # agent_id => %{last_ts, handler_pid, capabilities, load}
       agents: %{},
       # task_id => {task_map, [agent_id]} — open offers awaiting first accept
       offers: %{}
     }}
  end

  @impl true
  def handle_info(:tick, state) do
    Process.send_after(self(), :tick, @tick_ms)
    now = System.system_time(:millisecond)

    {evicted, alive} =
      Enum.split_with(state.agents, fn {_id, info} ->
        now - info.last_ts > @evict_after_ms
      end)

    Enum.each(evicted, fn {agent_id, _info} ->
      Logger.warning("[Watchdog] Evicting silent agent #{agent_id}")
      Cluster.Scheduler.Server.reassign_agent(agent_id)
    end)

    {:noreply, %{state | agents: Map.new(alive)}}
  end

  @impl true
  def handle_cast({:agent_connected, agent_id, handler_pid, capabilities}, state) do
    info = %{
      last_ts: System.system_time(:millisecond),
      handler_pid: handler_pid,
      capabilities: capabilities,
      load: 0.0
    }

    agents = Map.put(state.agents, agent_id, info)
    new_state = %{state | agents: agents}

    # Try to offer an assignable task immediately
    case Cluster.Scheduler.Server.next_assignable(capabilities) do
      {:ok, task} ->
        new_offers = maybe_add_offer(new_state.offers, task["id"], task, agent_id)
        send(handler_pid, {:push, %{"type" => "task.offer", "task" => task}})
        {:noreply, %{new_state | offers: new_offers}}

      :none ->
        {:noreply, new_state}
    end
  end

  def handle_cast({:agent_disconnected, agent_id}, state) do
    agents = Map.delete(state.agents, agent_id)
    Cluster.Scheduler.Server.reassign_agent(agent_id)
    {:noreply, %{state | agents: agents}}
  end

  def handle_cast({:heartbeat, agent_id, load, ts, handler_pid}, state) do
    case Map.get(state.agents, agent_id) do
      nil ->
        {:noreply, state}

      info ->
        updated = %{info | last_ts: ts, load: load, handler_pid: handler_pid}
        {:noreply, %{state | agents: Map.put(state.agents, agent_id, updated)}}
    end
  end

  def handle_cast({:accepted, agent_id, task_id}, state) do
    case Map.get(state.offers, task_id) do
      nil ->
        # Offer already resolved or unknown — ignore
        {:noreply, state}

      {task, competing_agents} ->
        case Cluster.Scheduler.Server.assign(task_id, agent_id) do
          {:ok, task_from_scheduler} ->
            actual_task = task_from_scheduler || task

            # Winner gets go
            if info = Map.get(state.agents, agent_id) do
              send(info.handler_pid, {:push, %{"type" => "task.go", "task" => actual_task}})
            end

            # Everyone else gets cancel
            Enum.each(competing_agents, fn a_id ->
              if a_id != agent_id do
                if info = Map.get(state.agents, a_id) do
                  send(info.handler_pid, {:push, %{"type" => "task.cancel", "task_id" => task_id}})
                end
              end
            end)

            {:noreply, %{state | offers: Map.delete(state.offers, task_id)}}

          {:error, _} ->
            # Task gone (already assigned by concurrent accept) — cancel all
            Enum.each(competing_agents, fn a_id ->
              if info = Map.get(state.agents, a_id) do
                send(info.handler_pid, {:push, %{"type" => "task.cancel", "task_id" => task_id}})
              end
            end)

            {:noreply, %{state | offers: Map.delete(state.offers, task_id)}}
        end
    end
  end

  def handle_cast({:decline, task_id}, state) do
    # Mid-task cancellation from Pi — put task back in queue
    Cluster.Scheduler.Server.reassign(task_id)
    {:noreply, state}
  end

  def handle_cast({:tasks_available, tasks}, state) do
    new_offers =
      Enum.reduce(tasks, state.offers, fn task, offers ->
        task_id = task["id"]

        # Skip tasks already in an open offer race
        if Map.has_key?(offers, task_id) do
          offers
        else
          required = MapSet.new(task["requires"] || [])

          capable =
            state.agents
            |> Enum.filter(fn {_id, info} ->
              MapSet.subset?(required, MapSet.new(info.capabilities))
            end)

          case capable do
            [] ->
              maybe_dispatch_headless(task)
              offers

            agents ->
              agent_ids = Enum.map(agents, fn {id, _} -> id end)

              Enum.each(agents, fn {_id, info} ->
                send(info.handler_pid, {:push, %{"type" => "task.offer", "task" => task}})
              end)

              Map.put(offers, task_id, {task, agent_ids})
          end
        end
      end)

    {:noreply, %{state | offers: new_offers}}
  end

  # ---------------------------------------------------------------------------
  # Private helpers
  # ---------------------------------------------------------------------------

  defp maybe_add_offer(offers, task_id, task, agent_id) do
    case Map.get(offers, task_id) do
      nil -> Map.put(offers, task_id, {task, [agent_id]})
      {t, agents} -> Map.put(offers, task_id, {t, [agent_id | agents]})
    end
  end

  # Headless fallback — when no connected WS agent can take a task and the
  # cluster has a `pi` binary configured, spawn a PortWorker to execute it
  # directly. The synthetic agent_id keeps the assignment record valid; the
  # PortWorker reports back via Scheduler.Server.complete/fail just like a
  # remote Pi agent would.
  defp maybe_dispatch_headless(task) do
    case Application.get_env(:elixir_cluster, :pi_binary) do
      nil ->
        :ok

      "" ->
        :ok

      pi_path ->
        task_id = task["id"]
        headless_agent = "headless:" <> task_id

        case Cluster.Scheduler.Server.assign(task_id, headless_agent) do
          {:ok, _task} ->
            spec = Cluster.Worker.PortWorker.child_spec({task, pi_path})

            case Cluster.Worker.Supervisor.start_worker(spec) do
              {:ok, _pid} ->
                Logger.info("[Watchdog] dispatched #{task_id} to headless PortWorker")
                :ok

              {:error, {:already_started, _pid}} ->
                :ok

              {:error, reason} ->
                Logger.error("[Watchdog] PortWorker start failed for #{task_id}: #{inspect(reason)}")
                Cluster.Scheduler.Server.reassign(task_id)
                :ok
            end

          {:error, _reason} ->
            :ok
        end
    end
  end
end
