import Config

config :elixir_cluster,
  port: System.get_env("PORT", "4000") |> String.to_integer(),
  pi_binary: System.get_env("PI_BINARY")
