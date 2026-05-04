defmodule Cluster.Worker.Registry do
  @moduledoc false

  def child_spec(_opts) do
    {Horde.Registry,
     name: __MODULE__,
     keys: :unique,
     members: :auto}
  end

  def via(key) do
    {:via, Horde.Registry, {__MODULE__, key}}
  end

  def lookup(key) do
    case Horde.Registry.lookup(__MODULE__, key) do
      [{pid, _}] -> {:ok, pid}
      [] -> :error
    end
  end

  def all do
    Horde.Registry.select(__MODULE__, [{{:_, :"$1", :_}, [], [:"$1"]}])
  end
end
