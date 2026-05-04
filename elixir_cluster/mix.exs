defmodule ElixirCluster.MixProject do
  use Mix.Project

  def project do
    [
      app: :elixir_cluster,
      version: "0.1.0",
      elixir: "~> 1.19",
      start_permanent: Mix.env() == :prod,
      deps: deps()
    ]
  end

  def application do
    [
      extra_applications: [:logger],
      mod: {Cluster.Application, []}
    ]
  end

  defp deps do
    [
      {:horde, "~> 0.9"},
      {:bandit, "~> 1.0"},
      {:websock_adapter, "~> 0.5"},
      {:jason, "~> 1.4"}
    ]
  end
end
