pub mod commands;
mod progress;

#[cfg(test)]
mod tests;

use mintcat_game_core::GameIntegrator;
use mintcat_game_drg::Drg;
use mintcat_game_drgrc::RogueCore;

enum Game {
    Drg,
    RogueCore,
}

impl Game {
    fn from_pak(path: &str) -> Self {
        if path.ends_with(mintcat_game_drgrc::MAIN_PAK) {
            Self::RogueCore
        } else {
            Self::Drg
        }
    }

    fn from_name(name: &str) -> Self {
        if name.eq_ignore_ascii_case("rc") {
            Self::RogueCore
        } else {
            Self::Drg
        }
    }

    fn integrator(&self) -> &'static dyn GameIntegrator {
        match self {
            Self::Drg => &Drg,
            Self::RogueCore => &RogueCore,
        }
    }
}
