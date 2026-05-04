defmodule Cluster.Worker.Supervisor do
  @moduledoc false

  def child_spec(_opts) do
    {Horde.DynamicSupervisor,
     name: __MODULE__,
     strategy: :one_for_one,
     members: :auto,
     distribution_strategy: Horde.UniformDistribution}
  end

  def start_worker(child_spec) do
    case Horde.DynamicSupervisor.start_child(__MODULE__, child_spec) do
      {:error, {:node_dead_or_shutting_down, _}} ->
        Process.sleep(500)
        Horde.DynamicSupervisor.start_child(__MODULE__, child_spec)

      other ->
        other
    end
  end
end
